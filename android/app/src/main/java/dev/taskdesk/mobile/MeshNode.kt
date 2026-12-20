package dev.taskdesk.mobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.os.Build
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/**
 * The Dreamshift network on this phone (docs/mesh.md, "The client contract"): the Go node of `mesh/mobile`, built with
 * gomobile into taskdesk-net.aar (scripts/mesh-android.sh). Userspace, no VpnService: it carries only this app's own
 * requests. The node opens a proxy on 127.0.0.1:<port> to the server's phone listener; every request there carries
 * the per-start secret in `X-Taskdesk-Net` (`Api`).
 *
 * The node runs while the app is in front (`foreground`, from the process lifecycle in DreamshiftApp) and stops in the
 * background, but not under a request on its way ([began]/[ended]: a send the person made right before leaving the
 * app finishes first). A call from the background (a notification's action, the push token) starts it for that call;
 * it stops again after [IDLE_MS] without a call. Every request that waits for the node waits for the same start
 * ([ensure]; one start, never one per request). Its keys live in the app's no-backup files, one folder per server;
 * the join key is used only for the first start (pairing) and never stored. A change of the phone's network does not
 * start it again: the running node is told ([networkChanged]). docs/mesh.md "Requests and the connection".
 */
object MeshNode {
    /** The Go side, swappable in tests. */
    interface Engine {
        fun start(control: String, key: String, stateDir: String, hostname: String, target: String): String
        fun stop()
        /** Tells the running node that the phone's network changed (`mobile.NetworkChanged`). */
        fun networkChanged(ifName: String, gateway: String)
    }

    @Serializable
    data class Running(val listen: String, val secret: String, val ip: String = "")

    const val HEADER = "X-Taskdesk-Net"
    const val IDLE_MS = 30_000L

    private val json = Json { ignoreUnknownKeys = true }
    private val lock = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    /** Network reports go to Go one at a time, in the order the phone gave them: on the IO pool a "lost" and the next
     *  network could overtake each other and leave the node waiting for a network it already has. */
    private val tells = Dispatchers.IO.limitedParallelism(1)
    /** The app's no-backup files folder (`init`). */
    private var root: File? = null
    var engine: Engine = GoEngine
    @Volatile private var running: Running? = null
    @Volatile private var runningFor: MeshLink? = null
    @Volatile var foreground = false
        private set
    private var idleStop: Job? = null

    fun init(ctx: Context) {
        root = ctx.noBackupFilesDir
        val app = ctx.applicationContext
        current = { Pairing.load(app)?.mesh }
        watchNetwork(ctx)
    }

    /** The current server's network (the saved servers' current one); swappable in tests. */
    @Volatile var current: () -> MeshLink? = { null }

    /**
     * Whether a node for `link` may start now (pure, tested; the same rule as iOS's
     * `MeshNet.mayStart`). One node runs at a time, so a start for one server ends another's. While the app is in front
     * that must never be the current server's: two servers' requests would end each other's node every few seconds and
     * neither would ever connect. In the background (a notification's action of another server), with no current server
     * on the network, or for a join (`takeOver`) a start goes ahead.
     */
    fun mayStart(link: MeshLink, current: MeshLink?, inFront: Boolean, takeOver: Boolean): Boolean =
        takeOver || !inFront || current == null || current == link

    /** Tests: the folder that holds the nodes' keys. */
    internal fun initForTest(dir: File) { root = dir }

    /** The answer of `mobile.Start`: {"listen":"127.0.0.1:<port>","secret":"…","ip":"…"}; only a loopback address. */
    fun parseAnswer(text: String): Running {
        val r = json.decodeFromString(Running.serializer(), text)
        val port = r.listen.removePrefix("127.0.0.1:").toIntOrNull()
        if (!r.listen.startsWith("127.0.0.1:") || port == null || port !in 1..65535 || r.secret.length < 16) {
            throw IOException(tr("The Dreamshift network answered an address that is not this phone's own"))
        }
        return r
    }

    /** This phone's name on the network: "android-<model>", lower case letters, digits and dashes. */
    fun hostname(model: String = Build.MODEL ?: ""): String {
        val m = model.lowercase().map { if (it in 'a'..'z' || it in '0'..'9') it else '-' }.joinToString("")
            .replace(Regex("-+"), "-").trim('-')
        return ("android" + if (m.isEmpty()) "" else "-$m").take(48).trimEnd('-')
    }

    /** One folder per server (its control URL), in the app's files that are never backed up. */
    fun stateDir(root: File, link: MeshLink): File {
        val h = MessageDigest.getInstance("SHA-256").digest(link.control.toByteArray()).joinToString("") { "%02x".format(it) }
        return File(root, "mesh/" + h.take(16))
    }

    /** The local proxy's base URL for a pairing on the network, starting the node when it is not running. Blocks. */
    suspend fun base(link: MeshLink): String = "http://" + ensure(link, null).listen

    /** The same for code that runs on a worker thread already (media, the live view's socket). */
    fun baseBlocking(link: MeshLink): String = runBlocking { base(link) }

    /** The secret of the running node for this link (null when it is not running). */
    fun secretFor(link: MeshLink): String? = running?.takeIf { runningFor == link }?.secret

    /** The node did not start. `left`: it never can without a new invite link (its keys are gone or the server removed
     *  this device), so a request does not wait for it; `removed`: the server removed this device and Store should
     *  disconnect from it right away. */
    class StartException(message: String, val left: Boolean = false, val removed: Boolean = false) : IOException(message)

    fun isRemovedError(message: String?): Boolean =
        message?.contains("device removed from the network", ignoreCase = true) == true

    /** Why a join failed, for "Cannot connect to the Dreamshift network: …": an invite link that expired or was used
     *  already in plain words (the control server's "authkey expired" means nothing to a person), any other error as it
     *  is. iPhone: `MeshNet.joinProblem`. */
    fun joinProblem(message: String?): String? {
        val m = message?.lowercase() ?: return message
        if (!m.contains("authkey")) return message
        if (m.contains("expired")) return tr("the invite link has expired. Make a new one on a device that is already connected")
        if (m.contains("already") && m.contains("used")) return tr("the invite link was used already. Make a new one on a device that is already connected")
        return message
    }

    private val removedEvents = MutableSharedFlow<MeshLink>(extraBufferCapacity = 4)
    /** Emitted when the coordination server says this device was removed from a server's network. */
    val deviceRemoved: SharedFlow<MeshLink> = removedEvents
    fun notifyRemoved(link: MeshLink) { removedEvents.tryEmit(link) }

    /** The node's state for requests: stopped, starting, ready, or recovering (requests got no answer a moment ago,
     *  or the phone's network just changed: they wait and go out again). */
    enum class State { STOPPED, STARTING, READY, RECOVERING }

    fun state(now: Long = System.currentTimeMillis()): State = when {
        running == null -> if (starting?.isActive == true) State.STARTING else State.STOPPED
        settling(now) || failingSince != 0L -> State.RECOVERING
        else -> State.READY
    }

    /** The start under way, shared by every request that waits for the node: one start, never one per request (a
     *  start that failed is not tried again by each waiting request in turn, each up to a minute). */
    @Volatile private var starting: Deferred<Running>? = null
    @Volatile private var startingFor: MeshLink? = null
    private val startLock = Any()

    /**
     * Starts the node for `link` (with `key` only when pairing) or returns the running one; every caller of a start
     * under way waits for the same one. A node of another server stops first, but while the app is in front only for
     * the current server or a join (`takeOver`, [mayStart]): a request that still holds the server the app was on
     * before fails instead. `within`: wait at most so many ms (the start goes on for the next request); null: until it
     * is done.
     */
    suspend fun ensure(link: MeshLink, key: String?, within: Long? = null, takeOver: Boolean = false): Running {
        running?.takeIf { runningFor == link }?.let { r -> if (!foreground) scheduleIdleStop(); return r }
        // Only the current server's node starts while the app is in front; a pairing (a join key) is a join.
        if (!mayStart(link, current(), foreground, takeOver || !key.isNullOrEmpty())) {
            ErrorLog.add("Dreamshift network: not started for ${link.control}, another server is open") // i18n-ignore: log line
            throw StartException(tr("Cannot connect to the Dreamshift network: {error}", "error" to tr("another server is open in the app")))
        }
        // Pairing (a join key) starts on its own: a start without the key could not register the node.
        val start: Deferred<Running> = if (!key.isNullOrEmpty()) scope.async { lock.withLock { startLocked(link, key) } } else synchronized(startLock) {
            starting?.takeIf { startingFor == link && it.isActive } ?: scope.async { lock.withLock { startLocked(link, null) } }.also { d ->
                starting = d; startingFor = link
                d.invokeOnCompletion { synchronized(startLock) { if (starting === d) { starting = null; startingFor = null } } }
            }
        }
        val r = if (within == null) start.await() else withTimeoutOrNull(within) { start.await() } ?: throw StartException(tr("it is still starting"))
        if (!foreground) scheduleIdleStop()
        return r
    }

    private suspend fun startLocked(link: MeshLink, key: String?): Running = running?.takeIf { runningFor == link } ?: withContext(Dispatchers.IO) {
        val home = root ?: throw StartException(tr("The app has not started yet"))
        if (running != null) stopLocked()
        val dir = stateDir(home, link)
        // Without a key the node can only come back with its saved keys; never wait for a login that cannot come.
        if (key.isNullOrEmpty() && dir.list().isNullOrEmpty()) throw StartException(tr("This device was removed from the Dreamshift network. Connect it again to continue."), left = true, removed = true)
        dir.mkdirs()
        // The interface the node binds to is the process's (the engine's netmon), not the node's: name the phone's
        // current one, else a node started after a network change in the background binds to the interface that is
        // gone and never reaches its server ("tsnet.Up: context deadline exceeded").
        if (lastNetwork != null) runCatching { engine.networkChanged(lastIf, lastGateway) }
        val text = try {
            engine.start(link.control, key.orEmpty(), dir.path, hostname(), link.target)
        } catch (e: Exception) {
            if (isRemovedError(e.message)) {
                throw StartException(tr("This device was removed from the Dreamshift network. Connect it again to continue."), left = true, removed = true)
            }
            // gomobile turns a Go error into an Exception; its text names no secret.
            throw StartException(tr("Cannot connect to the Dreamshift network: {error}", "error" to joinProblem(e.message)))
        }
        parseAnswer(text).also { running = it; runningFor = link; failingSince = 0L }
    }

    /** Requests on their way through the node ([began]/[ended], Api). */
    private val inFlight = AtomicInteger(0)
    @Volatile private var stopWhenIdle = false

    /** A request goes out through the node (`Api`); [ended] when it is done. */
    fun began() { inFlight.incrementAndGet() }
    fun ended() {
        if (inFlight.updateAndGet { maxOf(0, it - 1) } == 0 && stopWhenIdle && !foreground) {
            stopWhenIdle = false
            scope.launch { stopIfIdle() }
        }
    }

    /**
     * The app came to the front or went to the background. In front: the node of the paired server starts (the
     * shared start), and a node that kept running (a quick switch to another app) is told to look at the phone's
     * network again, as after a network change: its sockets may have gone stale while the app slept. In the
     * background: it stops, once the requests on their way are done.
     */
    fun setForeground(on: Boolean, link: MeshLink?) {
        foreground = on
        idleStop?.cancel()
        if (on) {
            stopWhenIdle = false
            if (running != null && lastNetwork != null) scope.launch { runCatching { engine.networkChanged(lastIf, lastGateway) } }
            if (link != null) scope.launch { runCatching { ensure(link, null) } }
        } else if (inFlight.get() > 0) {
            stopWhenIdle = true
        } else {
            scope.launch { stopIfIdle() }
        }
    }

    suspend fun stop() = lock.withLock { withContext(Dispatchers.IO) { stopLocked() } }

    /** The background stop: only while the app is still away and no request is on its way (checked again under the
     *  lock, so a send that began after the stop was planned keeps the node). False: it stayed for them. */
    private suspend fun stopIfIdle(): Boolean = lock.withLock {
        if (foreground || inFlight.get() > 0) return@withLock false
        withContext(Dispatchers.IO) { stopLocked() }
        true
    }

    /** Unpair or remove a server: its node stops (another server's keeps running) and its keys go. */
    suspend fun forget(link: MeshLink) {
        lock.withLock { withContext(Dispatchers.IO) { if (runningFor == null || runningFor == link) stopLocked() } }
        root?.let { stateDir(it, link).deleteRecursively() }
    }

    private fun stopLocked() {
        failingSince = 0L
        if (running == null) return
        running = null; runningFor = null
        runCatching { engine.stop() }
    }

    /**
     * Starts the node again when a request through it got no answer (`Api`): at most every [RETRY_GAP_MS] (a server
     * that is really down does not make it start again and again) and never within [SETTLE_MS] of a network change
     * (the running node is finding its new path then; a start would only cut it off for longer), unless its requests
     * have got no answer for [STUCK_MS]: then it did not find its path, and the phone may report one change after
     * another, so waiting for a quiet network would keep the app offline until it goes to the background. `reason`
     * goes into the error log. False: not running for this server, too soon, or settling.
     */
    suspend fun restart(link: MeshLink, reason: String, force: Boolean = false, startAgain: Boolean = true, now: Long = System.currentTimeMillis()): Boolean {
        val did = lock.withLock {
            if (running == null || runningFor != link) return@withLock false
            if (!force && now - lastRestart < RETRY_GAP_MS) return@withLock false
            if (!force && settling(now)) return@withLock false
            lastRestart = now
            withContext(Dispatchers.IO) { stopLocked() }
            true
        }
        if (!did) return false
        ErrorLog.add("Dreamshift network: started again ($reason)")
        // Right away, so the next request finds it ready; in the background the next call starts it.
        if (startAgain && foreground) scope.launch { runCatching { ensure(link, null) } }
        return true
    }

    const val RETRY_GAP_MS = 15_000L
    const val SETTLE_MS = 10_000L
    const val STUCK_MS = 20_000L
    @Volatile private var lastRestart = 0L
    @Volatile private var lastChange = 0L
    @Volatile private var lastNetwork: String? = null
    @Volatile private var lastIf = ""
    @Volatile private var lastGateway = ""
    /** Requests through the node have got no answer without a break since then; 0 once one got an answer. */
    @Volatile private var failingSince = 0L

    /** The phone's network changed within the last [SETTLE_MS] and the node is not stuck: a read that failed is worth
     *  one more try on the same node after a moment (`Api`). */
    fun settling(now: Long = System.currentTimeMillis()): Boolean =
        now - lastChange < SETTLE_MS && !(failingSince != 0L && now - failingSince >= STUCK_MS)

    /** A request through the node got an answer from the server (`Api`). */
    fun answered() { failingSince = 0L }
    /** A request through the node got no answer (`Api`). */
    fun noAnswer(now: Long = System.currentTimeMillis()) { if (failingSince == 0L) failingSince = now }

    private val changes = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    /** One item after the node was told of a network change with a usable network: the list and the open chat load
     *  at once (`Store`), so the app does not stay offline until its next poll. */
    val changed: SharedFlow<Unit> = changes

    /**
     * A report of the phone's default network: an id of it (network, interface, addresses), or "none"; `ifName` and
     * `gateway` from its LinkProperties. The first one is only remembered. A different one while a node runs is told
     * to the node, which keeps running with the same port and secret: the Go node learns nothing of Android's network
     * by itself (it would look again only after 10 minutes) and would hang on the address that is gone. Measured with scripts/mesh-netswitch.sh: requests go on about 2 s after a 2 s gap, against
     * 4 to 6 s untold (on Android much longer) and 5 s plus the gap for a stop and start.
     */
    fun networkChanged(network: String, usable: Boolean, ifName: String = "", gateway: String = "", now: Long = System.currentTimeMillis()) {
        val before = lastNetwork
        lastNetwork = network
        lastIf = if (usable) ifName else ""
        lastGateway = if (usable) gateway else ""
        if (before == null || before == network) return
        // No node now (the app is in the background): only tell Go the interface for the next start.
        val to = engine
        val tellIf = lastIf
        val tellGateway = lastGateway
        if (runningFor == null) { scope.launch(tells) { runCatching { to.networkChanged(tellIf, tellGateway) } }; return }
        lastChange = now
        ErrorLog.add("Dreamshift network: the phone's network changed (${if (usable) ifName.ifEmpty { "usable" } else "none"})")
        scope.launch(tells) {
            runCatching { to.networkChanged(tellIf, tellGateway) }
            if (usable) changes.tryEmit(Unit)
        }
    }

    /** Tests: forget the last network, the last start-again and the last change. */
    internal fun resetWatchForTest() {
        lastNetwork = null; lastIf = ""; lastGateway = ""; lastRestart = 0L; lastChange = 0L; failingSince = 0L
        inFlight.set(0); stopWhenIdle = false; foreground = false
    }

    private fun watchNetwork(ctx: Context) {
        val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return
        runCatching {
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                // Also called right after a new default network is available: covers a switch and a new address.
                override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                    val gateway = lp.routes.firstOrNull { it.isDefaultRoute && it.gateway != null }?.gateway?.hostAddress.orEmpty()
                    val ifName = lp.interfaceName.orEmpty()
                    networkChanged("$network|$ifName|" + lp.linkAddresses.mapNotNull { it.address.hostAddress }.sorted().joinToString(","), true, ifName, gateway)
                }
                override fun onLost(network: Network) = networkChanged("none", false)
            })
        }
    }

    private fun scheduleIdleStop() {
        idleStop?.cancel()
        idleStop = scope.launch {
            delay(IDLE_MS)
            // A request still on its way keeps the node; the last one to end stops it.
            if (!foreground && !stopIfIdle()) stopWhenIdle = true
        }
    }

    private object GoEngine : Engine {
        override fun start(control: String, key: String, stateDir: String, hostname: String, target: String): String =
            dev.taskdesk.mesh.mobile.Mobile.start(control, key, stateDir, hostname, target)
        override fun stop() = dev.taskdesk.mesh.mobile.Mobile.stop()
        override fun networkChanged(ifName: String, gateway: String) = dev.taskdesk.mesh.mobile.Mobile.networkChanged(ifName, gateway)
    }
}
