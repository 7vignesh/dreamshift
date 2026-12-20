package meshclient

// The phone apps' local browser (docs/mesh.md, "Pages and links"): the web view loads a task's files and a share's
// page from a loopback address of this process and uses its own network stack for them (cache, Range for video,
// WebSockets, form posts, downloads), instead of an app-side loader that fetches every request itself. The web view
// cannot send the bearer token or the node's secret, so these listeners add what the server needs and nothing else:
//
//   - Files: one listener for `/local-browser/<token>/…` (and the older `/preview/…`). The page's own token in the
//     path is the key, as on the web, so the listener asks for no secret; the pages run in a sandbox without an
//     origin of their own. GET and HEAD only. The person's bearer token goes to the server, so the owner of a task
//     sees the whole folder, as before.
//   - One listener per share: it answers at the share's own origin (127.0.0.1:<its port>), so the page's
//     root-relative links and redirects work, and forwards everything to `/s/<id>/…` of the server with the bearer
//     token. Another app on the phone can reach the port, so the first request must be the app's one-time address
//     `/__td/open/<token>?to=<path>`: it sets a cookie for this listener, and every later request needs it. A
//     request that another page's origin starts (Origin or Referer of another origin, Sec-Fetch-Site not same-origin)
//     is refused, so a page of one share cannot pull in another share's files through the shared cookie jar of
//     127.0.0.1. Cookies a share sets are kept here per share and never reach the web view's own jar, because the
//     jar ignores ports and would hand them to every other loopback page.
//
// Nothing else of the server is reachable through them: no `/api`, no `/ws`, no path with `.` or `..` segments.
// The listeners belong to the process, not to the node: a node that stops and starts again (the app in the
// background) keeps its listeners and ports, so an open page stays valid; requests meanwhile get 502 with ErrorHeader.

import (
	"crypto/subtle"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// previewOpenPath is where the app opens a share listener once: `/__td/open/<token>?to=/page`.
const previewOpenPath = "/__td/open/"

// Preview owns the preview listeners of one process.
type Preview struct {
	node func() *Node // the running node, nil while none runs

	mu     sync.Mutex
	files  *previewListener
	shares map[string]*previewListener
}

// NewPreview makes the listeners' owner; node returns the node that is running now (nil when none).
func NewPreview(node func() *Node) *Preview {
	return &Preview{node: node, shares: map[string]*previewListener{}}
}

type previewListener struct {
	p       *Preview
	share   string // the share's id; "" for the files listener
	srv     *http.Server
	ln      net.Listener
	addr    string // "127.0.0.1:<port>"
	port    int
	token   string // share listeners: the one-time open token
	cookie  string // share listeners: the cookie's name
	jar     *cookiejar.Jar
	mu      sync.Mutex
	dead    atomic.Bool // Serve ended by itself (the socket was closed under it)
	bearer  string
	proxy   *httputil.ReverseProxy
	handler http.Handler
}

func validShareID(id string) bool {
	if len(id) < 12 || len(id) > 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// Files returns the port of the files listener (started on the first call). bearer is the person's token for the
// server; a later call with another one replaces it.
func (p *Preview) Files(bearer string) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.files == nil || !p.files.alive() {
		l, err := p.revive(p.files, "")
		if err != nil {
			return 0, err
		}
		p.files = l
	}
	p.files.setBearer(bearer)
	return p.files.port, nil
}

// Share returns the port and the one-time open token of a share's listener (started on the first call).
func (p *Preview) Share(id, bearer string) (port int, token string, err error) {
	if !validShareID(id) {
		return 0, "", fmt.Errorf("meshclient: %q is not a share id", id)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	l := p.shares[id]
	if l == nil || !l.alive() {
		if l, err = p.revive(l, id); err != nil {
			return 0, "", err
		}
		p.shares[id] = l
	}
	l.setBearer(bearer)
	return l.port, l.token, nil
}

// CloseShare ends a share's listener (the share is closed in the app).
func (p *Preview) CloseShare(id string) {
	p.mu.Lock()
	l := p.shares[id]
	delete(p.shares, id)
	p.mu.Unlock()
	if l != nil {
		l.close()
	}
}

// Close ends every listener (the person left the server); the next call starts new ones.
func (p *Preview) Close() {
	p.mu.Lock()
	ls := make([]*previewListener, 0, len(p.shares)+1)
	if p.files != nil {
		ls = append(ls, p.files)
	}
	for _, l := range p.shares {
		ls = append(ls, l)
	}
	p.files = nil
	p.shares = map[string]*previewListener{}
	p.mu.Unlock()
	for _, l := range ls {
		l.close()
	}
}

// revive starts the listener again when the system closed its socket (iOS closes a suspended app's sockets): on the
// same port when it is free (so the page's address, its cookie and its storage stay), else on a new one. old may be nil.
func (p *Preview) revive(old *previewListener, share string) (*previewListener, error) {
	if old == nil {
		return p.listen(share, 0)
	}
	old.close()
	l, err := p.listen(share, old.port)
	if err != nil {
		return p.listen(share, 0)
	}
	if share != "" {
		l.token, l.cookie, l.jar = old.token, old.cookie, old.jar
	}
	return l, nil
}

// alive tells whether the listener still takes connections: Serve may have ended, or the system closed the socket
// without a word (a dial then fails), and the web view would only show "could not connect".
func (l *previewListener) alive() bool {
	if l.dead.Load() {
		return false
	}
	c, err := net.DialTimeout("tcp", l.addr, 500*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func (p *Preview) listen(share string, port int) (*previewListener, error) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return nil, err
	}
	l := &previewListener{p: p, share: share, ln: ln, addr: ln.Addr().String(), port: ln.Addr().(*net.TCPAddr).Port}
	if share != "" {
		l.token = newSecret()
		l.cookie = fmt.Sprintf("tdp%d", l.port)
		l.jar, _ = cookiejar.New(nil)
	}
	l.proxy = &httputil.ReverseProxy{
		Rewrite:        l.rewrite,
		Transport:      previewTransport{p},
		FlushInterval:  -1, // video, server-sent events
		ErrorHandler:   proxyError,
		ModifyResponse: l.modify,
	}
	l.srv = &http.Server{Handler: http.HandlerFunc(l.serve), ReadHeaderTimeout: 30 * time.Second}
	go func() {
		if err := l.srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			l.dead.Store(true)
		}
	}()
	return l, nil
}

// close ends the listener at once: Server.Close alone misses a listener whose Serve goroutine has not started yet.
func (l *previewListener) close() {
	_ = l.srv.Close()
	_ = l.ln.Close()
}

func (l *previewListener) setBearer(b string) {
	l.mu.Lock()
	l.bearer = b
	l.mu.Unlock()
}

func (l *previewListener) bearerToken() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.bearer
}

// previewTransport sends a request through the node that runs now; without one the proxy answers 502 "unreachable".
type previewTransport struct{ p *Preview }

func (t previewTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	n := t.p.node()
	if n == nil || n.transport == nil || n.target == "" {
		return nil, dialError{errors.New("the Dreamshift network is not running")}
	}
	if n.removed.Load() {
		return nil, ErrRemoved
	}
	r.URL.Host = n.target
	r.Host = strings.TrimSuffix(n.target, ":80")
	return n.transport.RoundTrip(r)
}

// cleanPath refuses a path that could leave the prefix it is given: `.` or `..` segments (also percent-encoded, which
// URL parsing has decoded in Path), a backslash, a NUL or a double slash at the start.
func cleanPath(u *url.URL) bool {
	p := u.Path
	if p == "" || p[0] != '/' || strings.ContainsAny(p, "\\\x00") || strings.HasPrefix(p, "//") {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

func (l *previewListener) serve(w http.ResponseWriter, r *http.Request) {
	// A page on the web (DNS rebinding) reaches this address under its own name: only the loopback address itself.
	if r.Host != l.addr {
		http.Error(w, "wrong host", http.StatusMisdirectedRequest)
		return
	}
	if !cleanPath(r.URL) {
		http.Error(w, "bad path", http.StatusBadRequest)
		return
	}
	if l.share == "" {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !strings.HasPrefix(r.URL.Path, "/local-browser/") && !strings.HasPrefix(r.URL.Path, "/preview/") {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		l.proxy.ServeHTTP(w, r)
		return
	}
	if strings.HasPrefix(r.URL.Path, previewOpenPath) {
		l.open(w, r)
		return
	}
	if r.Method == http.MethodConnect || r.Method == http.MethodTrace {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	c, err := r.Cookie(l.cookie)
	if err != nil || subtle.ConstantTimeCompare([]byte(c.Value), []byte(l.token)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if !l.sameOrigin(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	l.proxy.ServeHTTP(w, r)
}

// open is the app's first request to a share: it sets the cookie and goes on to the page.
func (l *previewListener) open(w http.ResponseWriter, r *http.Request) {
	given := strings.TrimPrefix(r.URL.Path, previewOpenPath)
	if subtle.ConstantTimeCompare([]byte(given), []byte(l.token)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	to := r.URL.Query().Get("to")
	if to == "" {
		to = "/"
	}
	if to[0] != '/' || strings.HasPrefix(to, "//") || strings.ContainsAny(to, "\\\r\n") {
		http.Error(w, "bad target", http.StatusBadRequest)
		return
	}
	// Only a path on this listener: parsed and rebuilt from its path and query, never a scheme or a host.
	u, err := url.Parse(to)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil {
		http.Error(w, "bad target", http.StatusBadRequest)
		return
	}
	local := url.URL{Path: u.Path, RawPath: u.RawPath, RawQuery: u.RawQuery}
	http.SetCookie(w, &http.Cookie{Name: l.cookie, Value: l.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Location", local.String())
	w.WriteHeader(http.StatusSeeOther)
}

// sameOrigin refuses a request that a page of another origin starts. The cookie jar of 127.0.0.1 ignores ports, so
// the cookie alone does not tell which page asks.
func (l *previewListener) sameOrigin(r *http.Request) bool {
	self := "http://" + l.addr
	// A top-level navigation (`navigate` + `document`) may come from anywhere: the app's own open address redirects,
	// and Chrome calls a navigation that an app started "cross-site" even after the redirect. A page that
	// navigates away cannot read what it opens (another origin); scripts, fetches and frames stay refused.
	navigation := strings.EqualFold(r.Header.Get("Sec-Fetch-Mode"), "navigate") && strings.EqualFold(r.Header.Get("Sec-Fetch-Dest"), "document")
	switch strings.ToLower(r.Header.Get("Sec-Fetch-Site")) {
	case "", "same-origin", "none":
	default:
		if !navigation {
			return false
		}
	}
	if o := r.Header.Get("Origin"); o != "" && o != self {
		return false
	}
	if ref := r.Header.Get("Referer"); ref != "" {
		u, err := url.Parse(ref)
		if err != nil || u.Scheme+"://"+u.Host != self {
			return false
		}
	}
	return true
}

// Request headers that go on to the server; everything else (Cookie, Authorization, Origin, Referer, Forwarded…) is
// the page's or the phone's own and stays here.
var previewForward = map[string]bool{
	"Accept": true, "Accept-Language": true, "Range": true, "If-Range": true, "If-None-Match": true,
	"If-Modified-Since": true, "Content-Type": true, "Content-Length": true, "Content-Encoding": true,
	"Connection": true, "Upgrade": true, "Sec-Websocket-Key": true, "Sec-Websocket-Version": true,
	"Sec-Websocket-Protocol": true, "Sec-Websocket-Extensions": true, "Sec-Fetch-Dest": true,
	"User-Agent": true,
}

func (l *previewListener) rewrite(r *httputil.ProxyRequest) {
	out := r.Out
	in := r.In
	out.URL.Scheme = "http"
	out.Header = http.Header{}
	for k, v := range in.Header {
		if previewForward[http.CanonicalHeaderKey(k)] {
			out.Header[k] = v
		}
	}
	if l.share != "" {
		p := "/s/" + l.share + in.URL.EscapedPath()
		out.URL.Path, _ = url.PathUnescape(p)
		out.URL.RawPath = p
		if cs := l.jar.Cookies(l.shareCookieURL(out.URL.Path)); len(cs) > 0 {
			for _, c := range cs {
				out.AddCookie(c)
			}
		}
	}
	// The server renders Markdown and text only as a page (server/localbrowser.ts): tell a page from a fetch when the
	// web view does not.
	if out.Header.Get("Sec-Fetch-Dest") == "" {
		if strings.Contains(in.Header.Get("Accept"), "text/html") {
			out.Header.Set("Sec-Fetch-Dest", "document")
		} else {
			out.Header.Set("Sec-Fetch-Dest", "empty")
		}
	}
	if b := l.bearerToken(); b != "" {
		out.Header.Set("Authorization", "Bearer "+b)
	}
}

// shareCookieURL keys a share's cookie jar: its cookies belong to the share, whatever the server's name is. upstreamPath
// is the path of a request to the server (/s/<id>/app/x); the app knows it as /app/x, so a cookie with Path=/app
// matches there. The scheme is https so that Secure cookies, which the loopback hop to the server does not make
// unsafe, are sent back too.
func (l *previewListener) shareCookieURL(upstreamPath string) *url.URL {
	p := strings.TrimPrefix(upstreamPath, "/s/"+l.share)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	return &url.URL{Scheme: "https", Host: "share.invalid", Path: p}
}

func (l *previewListener) modify(res *http.Response) error {
	h := res.Header
	if loc := h.Get("Location"); loc != "" {
		if u, err := url.Parse(loc); err == nil && u.IsAbs() {
			// An address of the server's own name stays on this listener; another site goes on as it is (the app's
			// navigation rules decide).
			if t := nodeTarget(l.p); t != "" && (strings.EqualFold(u.Host, t) || strings.EqualFold(u.Host, strings.TrimSuffix(t, ":80"))) {
				u.Scheme, u.Host = "", ""
				h.Set("Location", u.String())
			}
		}
	}
	if l.share != "" {
		// The server names itself 127.0.0.1:<port>, which is not the jar's host: that Domain attribute would reject the
		// cookie, so the jar keeps it for the share's one host. Any other Domain is not this share's and stays refused.
		cookies := res.Cookies()
		for _, c := range cookies {
			if strings.TrimPrefix(c.Domain, ".") == "127.0.0.1" {
				c.Domain = ""
			}
		}
		l.jar.SetCookies(l.shareCookieURL(res.Request.URL.Path), cookies) // set by ReverseProxy to the request it sent
		// A share's page is its own origin: another page cannot read it through CORS.
		for k := range h {
			if strings.HasPrefix(strings.ToLower(k), "access-control-") {
				h.Del(k)
			}
		}
	}
	for _, k := range []string{"Alt-Svc", "Strict-Transport-Security", "Set-Cookie"} {
		h.Del(k)
	}
	return nil
}

func nodeTarget(p *Preview) string {
	if n := p.node(); n != nil {
		return n.target
	}
	return ""
}
