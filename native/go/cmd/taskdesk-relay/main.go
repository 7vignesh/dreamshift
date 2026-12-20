// taskdesk-relay: keeps a Claude Code session's stdin and stdout alive while the Dreamshift service restarts.
// The same program as deploy/taskdesk-relay.mjs (its header is the spec of the protocol), in Go: two Node processes
// per working session were about 100 MB, this one is a few MB. Both speak the same frames, so a Node relay serves a
// Go attach and the other way round (a deploy changes the attach while older sessions keep their relay).
// Installed by scripts/install-server.sh to /usr/local/libexec/taskdesk-relay; deploy/taskdesk-as prefers it.
//
//	taskdesk-relay serve <socket> -- <argv...>
//	taskdesk-relay attach <socket> <from>
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"strconv"
	"sync"
	"syscall"
	"time"
)

func envMs(name string, def int64) time.Duration {
	if v, err := strconv.ParseInt(os.Getenv(name), 10, 64); err == nil {
		return time.Duration(v) * time.Millisecond
	}
	return time.Duration(def) * time.Millisecond
}

func keep() int64 {
	if v, err := strconv.ParseInt(os.Getenv("RELAY_KEEP"), 10, 64); err == nil {
		return v
	}
	return 64 * 1024 * 1024
}

// client is one attached socket. Writes go through a queue drained by its own goroutine, so a slow reader never
// stops the relay from reading the child (the Node relay buffers the same way).
type client struct {
	conn     *net.UnixConn
	mu       sync.Mutex
	cond     *sync.Cond
	queue    [][]byte
	end      bool // after the queue: half-close and stop
	gone     bool
	finished bool
	ended    chan struct{}
}

func newClient(c *net.UnixConn) *client {
	cl := &client{conn: c, ended: make(chan struct{})}
	cl.cond = sync.NewCond(&cl.mu)
	go cl.pump()
	return cl
}

func (c *client) send(b []byte) {
	c.mu.Lock()
	if !c.gone && !c.end {
		c.queue = append(c.queue, b)
		c.cond.Signal()
	}
	c.mu.Unlock()
}

// finish sends b, then half-closes; ended is closed once it is out (or the socket failed).
func (c *client) finish(b []byte) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gone || c.end {
		return false
	}
	c.queue = append(c.queue, b)
	c.end = true
	c.cond.Signal()
	return true
}

func (c *client) isGone() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.gone
}

func (c *client) isFinished() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.finished
}

func (c *client) destroy() {
	c.mu.Lock()
	c.gone = true
	c.cond.Signal()
	c.mu.Unlock()
	c.conn.Close()
}

func (c *client) pump() {
	defer close(c.ended)
	for {
		c.mu.Lock()
		for len(c.queue) == 0 && !c.end && !c.gone {
			c.cond.Wait()
		}
		if c.gone {
			c.mu.Unlock()
			return
		}
		q := c.queue
		c.queue = nil
		end := c.end && len(q) == 0
		c.mu.Unlock()
		if end {
			err := c.conn.CloseWrite()
			c.mu.Lock()
			if err != nil {
				c.gone = true
			} else if !c.gone {
				c.finished = true
			}
			c.mu.Unlock()
			return
		}
		for _, b := range q {
			if _, err := c.conn.Write(b); err != nil {
				c.mu.Lock()
				c.gone = true
				c.mu.Unlock()
				return
			}
		}
	}
}

// stderrWait bounds how long the exit waits for the rest of stderr: a process the child left behind may keep it open.
const stderrWait = time.Second

// stderrKeep bounds the stderr that waits for the next client.
const stderrKeep = 64 * 1024

func errFrame(b []byte) []byte {
	enc, _ := json.Marshal(string(b))
	return append(append([]byte("\x00e "), enc...), '\n')
}

var attachLine = regexp.MustCompile(`^\x00a (\d+)$`)

func serve(sockPath string, argv []string) {
	var mu sync.Mutex
	spool := NewSpool(keep())
	var cl *client
	var missed []byte // stderr while no client is attached: often why the child failed right at its start
	exitCode := -1
	stdoutDone := false
	detachedAt := time.Now()
	var lingerTimer *time.Timer
	stopping := false
	lingerMs := envMs("RELAY_LINGER_MS", 10*60_000)
	detachedMs := envMs("RELAY_DETACHED_MS", 30*60_000)

	var exitOnce sync.Once
	done := func() {
		exitOnce.Do(func() {
			os.Remove(sockPath)
			os.Exit(0)
		})
	}
	// finish: with mu held. The end goes to the client once the child exited and its stdout is read.
	var finish func()
	finish = func() {
		if exitCode < 0 || !stdoutDone {
			return
		}
		if cl != nil && cl.isGone() {
			cl = nil
			detachedAt = time.Now()
		}
		if cl != nil {
			if lingerTimer != nil {
				lingerTimer.Stop()
				lingerTimer = nil
			}
			c := cl
			if !c.finish([]byte(fmt.Sprintf("\x00x %d\n", exitCode))) {
				if c.isGone() {
					cl = nil
					detachedAt = time.Now()
				} else {
					return
				}
			} else {
				go func() {
					<-c.ended
					mu.Lock()
					if c.isFinished() && (cl == c || cl == nil) {
						mu.Unlock()
						done()
						return
					}
					if cl == c {
						cl = nil
						detachedAt = time.Now()
					}
					finish()
					mu.Unlock()
				}()
				return
			}
		}
		// An explicit unit stop (including Send now) has no future client. A normal
		// service restart only detaches, so it still gets the full replay window.
		if stopping {
			done()
			return
		}
		if lingerTimer == nil {
			lingerTimer = time.AfterFunc(lingerMs, func() {
				mu.Lock()
				if lingerTimer == nil || cl != nil {
					mu.Unlock()
					return
				}
				mu.Unlock()
				done()
			})
		}
	}

	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = os.Environ()
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	// The child's stdin has one writer goroutine with a queue (like the Node relay's buffered stdin.write), so no client
	// goroutine ever blocks on a child that does not read, and nothing holding mu ever waits for a write.
	var inMu sync.Mutex
	inCond := sync.NewCond(&inMu)
	var inQueue [][]byte
	inClosed := false
	writeStdin := func(b []byte) {
		inMu.Lock()
		if !inClosed {
			inQueue = append(inQueue, b)
			inCond.Signal()
		}
		inMu.Unlock()
	}
	closeStdin := func() { // the queued data still goes first, like stream.end()
		inMu.Lock()
		inClosed = true
		inCond.Signal()
		inMu.Unlock()
	}
	go func() {
		for {
			inMu.Lock()
			for len(inQueue) == 0 && !inClosed {
				inCond.Wait()
			}
			if len(inQueue) == 0 {
				inMu.Unlock()
				stdin.Close()
				return
			}
			b := inQueue[0]
			inQueue[0] = nil
			inQueue = inQueue[1:]
			inMu.Unlock()
			stdin.Write(b) // a child that closed its stdin: ignored, like the Node relay
		}
	}()

	if err := cmd.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "taskdesk-relay: %v\n", err)
		mu.Lock()
		exitCode, stdoutDone = 127, true
		mu.Unlock()
	} else {
		go func() {
			buf := make([]byte, 64*1024)
			for {
				n, err := stdout.Read(buf)
				if n > 0 {
					mu.Lock()
					for _, l := range spool.Write(buf[:n]) {
						if cl != nil {
							cl.send(l.buf)
						}
					}
					mu.Unlock()
				}
				if err != nil {
					break
				}
			}
			mu.Lock()
			for _, l := range spool.Flush() {
				if cl != nil {
					cl.send(l.buf)
				}
			}
			stdoutDone = true
			finish()
			mu.Unlock()
		}()
		stderrDone := make(chan struct{})
		go func() {
			defer close(stderrDone)
			buf := make([]byte, 64*1024)
			for {
				n, err := stderr.Read(buf)
				if n > 0 {
					mu.Lock()
					if cl != nil && !cl.isGone() {
						cl.send(errFrame(buf[:n]))
					} else {
						missed = append(missed, buf[:n]...)
						missed = missed[max(0, len(missed)-stderrKeep):]
					}
					mu.Unlock()
				}
				if err != nil {
					return
				}
			}
		}()
		go func() {
			// Process.Wait, not cmd.Wait: that one closes the pipes, and the last stdout lines could be lost.
			st, err := cmd.Process.Wait()
			code := 127
			if err == nil {
				if ws, ok := st.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
					code = 128 + int(ws.Signal())
				} else {
					code = st.ExitCode()
				}
			}
			// Nothing goes to the client after the exit code, so the last words on stderr (often the reason) go first.
			select {
			case <-stderrDone:
			case <-time.After(stderrWait):
			}
			mu.Lock()
			exitCode = code
			finish()
			mu.Unlock()
		}()
	}

	// A child without a client for too long: the service is not coming back for it.
	go func() {
		for range time.Tick(30 * time.Second) {
			mu.Lock()
			if cl == nil && exitCode < 0 && time.Since(detachedAt) > detachedMs && cmd.Process != nil {
				cmd.Process.Signal(syscall.SIGTERM)
			}
			mu.Unlock()
		}
	}()

	sigs := make(chan os.Signal, 4)
	signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	go func() {
		for sig := range sigs {
			if sig == syscall.SIGTERM {
				mu.Lock()
				stopping = true
				if cl == nil || cl.isGone() {
					finish()
				}
				mu.Unlock()
			}
			if cmd.Process != nil {
				cmd.Process.Signal(syscall.SIGTERM)
			}
		}
	}()

	os.Remove(sockPath)
	restoreUmask := privateUmask() // the socket is made 0600 from the start
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sockPath, Net: "unix"})
	restoreUmask()
	if err != nil {
		fmt.Fprintf(os.Stderr, "taskdesk-relay: %v\n", err)
		os.Exit(1)
	}
	ln.SetUnlinkOnClose(false)
	os.Chmod(sockPath, 0o600)
	mu.Lock()
	finish() // a child that could not start
	mu.Unlock()

	for {
		conn, err := ln.AcceptUnix()
		if err != nil {
			time.Sleep(50 * time.Millisecond) // a lasting error (EMFILE) must not spin
			continue
		}
		go handle(conn, &mu, spool, &cl, &missed, &exitCode, &stdoutDone, &detachedAt, finish, writeStdin, closeStdin)
	}
}

func handle(conn *net.UnixConn, mu *sync.Mutex, spool *Spool, cl **client, missed *[]byte, exitCode *int, stdoutDone *bool, detachedAt *time.Time, finish func(), writeStdin func([]byte), closeStdin func()) {
	r := bufio.NewReaderSize(conn, 4096)
	// The attach line: "\0a <from>\n" within 100 bytes.
	var head []byte
	for {
		b, err := r.ReadByte()
		if err != nil {
			conn.Close()
			return
		}
		if b == '\n' {
			break
		}
		head = append(head, b)
		if len(head) > 100 {
			conn.Close()
			return
		}
	}
	m := attachLine.FindSubmatch(head)
	if m == nil {
		conn.Close()
		return
	}
	from, _ := strconv.ParseInt(string(m[1]), 10, 64)
	mu.Lock()
	lines, ok := spool.After(from)
	if !ok {
		mu.Unlock()
		conn.Write([]byte("\x00g\n"))
		conn.CloseWrite()
		io.Copy(io.Discard, r)
		conn.Close()
		return
	}
	// One client at a time: the newest attach wins.
	if *cl != nil {
		(*cl).destroy()
	}
	me := newClient(conn)
	*cl = me
	for _, l := range lines {
		me.send(l.buf)
	}
	if len(*missed) > 0 {
		me.send(errFrame(*missed))
		*missed = nil
	}
	cmds := NewCommands(func(d []byte) {
		mu.Lock()
		mine := *cl == me
		mu.Unlock()
		if mine {
			writeStdin(d)
		}
	}, func(c string) {
		mu.Lock()
		defer mu.Unlock()
		if *cl != me {
			return
		}
		if c == "eof" {
			closeStdin()
		} else if len(c) > 2 && c[:2] == "k " {
			if n, err := strconv.ParseInt(c[2:], 10, 64); err == nil {
				spool.Drop(n)
			}
		}
	})
	if *exitCode >= 0 && *stdoutDone {
		finish()
	}
	mu.Unlock()

	buf := make([]byte, 64*1024)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			cmds.Write(append([]byte(nil), buf[:n]...))
		}
		if err != nil {
			break
		}
	}
	// The client's end of writing: a half-close keeps it attached (it still reads the last lines and the exit).
	// It is gone once it closed the socket entirely (POLLHUP; the Node relay's 'close') or a write failed.
	for {
		select {
		case <-me.ended:
		default:
			if !peerClosed(conn, 500) {
				continue
			}
			me.destroy()
			<-me.ended
		}
		break
	}
	mu.Lock()
	if *cl == me {
		*cl = nil
		*detachedAt = time.Now()
		if !me.isFinished() {
			finish()
		}
	}
	mu.Unlock()
	conn.Close()
}

func attach(sockPath string, from string) {
	until := time.Now().Add(envMs("RELAY_CONNECT_MS", 15_000))
	var conn *net.UnixConn
	for {
		c, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: sockPath, Net: "unix"})
		if err == nil {
			conn = c
			break
		}
		if time.Now().After(until) {
			fmt.Fprintln(os.Stderr, "taskdesk-relay: the session is gone")
			os.Exit(75)
		}
		time.Sleep(100 * time.Millisecond)
	}
	signal.Ignore(syscall.SIGPIPE)
	if _, err := conn.Write([]byte("\x00a " + from + "\n")); err != nil {
		os.Exit(0)
	}
	// stdin's end only half-closes: a detach when the service went away; the last lines and the exit code still come.
	go func() {
		io.Copy(conn, os.Stdin)
		conn.CloseWrite()
	}()
	io.Copy(os.Stdout, conn)
	os.Exit(0)
}

func main() {
	a := os.Args[1:]
	switch {
	case len(a) > 3 && a[0] == "serve" && a[2] == "--":
		serve(a[1], a[3:])
	case len(a) == 3 && a[0] == "attach" && regexp.MustCompile(`^\d+$`).MatchString(a[2]):
		attach(a[1], a[2])
	default:
		fmt.Fprintln(os.Stderr, "usage: taskdesk-relay serve <socket> -- <argv...> | attach <socket> <from>")
		os.Exit(2)
	}
}
