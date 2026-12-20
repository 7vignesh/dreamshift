package meshclient

// The phone's preview listeners (preview.go) against a fake server: what they let through, what they add and what
// they keep out. No mesh: the node is a bare Node whose transport dials the fake server directly.

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type seen struct {
	mu   sync.Mutex
	reqs []*http.Request
}

func (s *seen) add(r *http.Request) {
	s.mu.Lock()
	s.reqs = append(s.reqs, r)
	s.mu.Unlock()
}

func (s *seen) last() *http.Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.reqs) == 0 {
		return nil
	}
	return s.reqs[len(s.reqs)-1]
}

func (s *seen) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.reqs)
}

// fakeServer answers like the phone listener: files by path, shares under /s/<id>/.
func fakeServer(t *testing.T, s *seen) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		s.add(r)
		switch {
		case r.URL.Path == "/local-browser/tok/clip.bin":
			http.ServeContent(w, r, "clip.bin", time.Time{}, strings.NewReader(strings.Repeat("0123456789", 100)))
		case r.URL.Path == "/local-browser/tok/redir":
			w.Header().Set("Location", "http://"+r.Host+"/local-browser/tok/clip.bin")
			w.WriteHeader(302)
		case r.URL.Path == "/local-browser/tok/away":
			w.Header().Set("Location", "https://example.com/x")
			w.WriteHeader(302)
		case r.URL.Path == "/local-browser/tok/cors":
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Set-Cookie", "a=b")
			io.WriteString(w, "x")
		case strings.HasSuffix(r.URL.Path, "/setcookie"):
			http.SetCookie(w, &http.Cookie{Name: "sess", Value: r.URL.Path, Path: "/"})
			w.Header().Set("Access-Control-Allow-Origin", "*")
			io.WriteString(w, "set")
		case strings.HasSuffix(r.URL.Path, "/setscoped"):
			// The server sees the share's own paths: /s/<id>/app/setscoped is /app/setscoped to the app.
			http.SetCookie(w, &http.Cookie{Name: "scoped", Value: "1", Path: "/app"})
			http.SetCookie(w, &http.Cookie{Name: "secure", Value: "1", Path: "/", Secure: true})
			http.SetCookie(w, &http.Cookie{Name: "dom", Value: "1", Path: "/", Domain: "127.0.0.1"})
			io.WriteString(w, "set")
		case strings.HasSuffix(r.URL.Path, "/echo"):
			b, _ := io.ReadAll(r.Body)
			io.WriteString(w, r.Method+":"+string(b)+":"+r.Header.Get("Cookie"))
		case strings.HasSuffix(r.URL.Path, "/ws") && r.Header.Get("Upgrade") == "websocket":
			c, brw, _ := w.(http.Hijacker).Hijack()
			defer c.Close()
			io.WriteString(brw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
			brw.Flush()
			line, _ := brw.ReadString('\n')
			io.WriteString(brw, "echo:"+line)
			brw.Flush()
		default:
			io.WriteString(w, "ok:"+r.URL.Path)
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func previewFor(t *testing.T, target string) *Preview {
	t.Helper()
	n := &Node{transport: &http.Transport{}, target: target}
	p := NewPreview(func() *Node { return n })
	t.Cleanup(p.Close)
	return p
}

// noRedirect: the tests look at the listener's own answer.
var client = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func get(t *testing.T, method, u string, hdr map[string]string, body string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest(method, u, strings.NewReader(body))
	for k, v := range hdr {
		if strings.EqualFold(k, "Host") {
			req.Host = v
		} else {
			req.Header.Set(k, v)
		}
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, u, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, string(b)
}

func addrOf(srv *httptest.Server) string { return strings.TrimPrefix(srv.URL, "http://") }

func TestFilesListenerAddsBearerAndKeepsRange(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	port, err := p.Files("BEARER")
	if err != nil {
		t.Fatal(err)
	}
	base := "http://127.0.0.1:" + itoa(port)
	res, body := get(t, "GET", base+"/local-browser/tok/clip.bin", map[string]string{"Range": "bytes=10-19", "Cookie": "mine=1", "Authorization": "Bearer evil", "Origin": "null", "Referer": "http://x/"}, "")
	if res.StatusCode != 206 || body != "0123456789" || res.Header.Get("Content-Range") != "bytes 10-19/1000" {
		t.Fatalf("range: %d %q %q", res.StatusCode, body, res.Header.Get("Content-Range"))
	}
	up := s.last()
	if up.Header.Get("Authorization") != "Bearer BEARER" {
		t.Fatalf("bearer: %q", up.Header.Get("Authorization"))
	}
	for _, h := range []string{"Cookie", "Origin", "Referer"} {
		if up.Header.Get(h) != "" {
			t.Fatalf("%s went on to the server: %q", h, up.Header.Get(h))
		}
	}
	// A new bearer (the person paired again) replaces the old one on the same port.
	if p2, _ := p.Files("NEW"); p2 != port {
		t.Fatalf("port changed: %d vs %d", p2, port)
	}
	get(t, "GET", base+"/local-browser/tok/other", nil, "")
	if s.last().Header.Get("Authorization") != "Bearer NEW" {
		t.Fatalf("new bearer not used")
	}
	// HEAD works, and the page/fetch hint is filled in when the web view sends none.
	res, _ = get(t, "HEAD", base+"/local-browser/tok/clip.bin", nil, "")
	if res.StatusCode != 200 {
		t.Fatalf("head: %d", res.StatusCode)
	}
	get(t, "GET", base+"/local-browser/tok/p.md", map[string]string{"Accept": "text/html,*/*"}, "")
	if s.last().Header.Get("Sec-Fetch-Dest") != "document" {
		t.Fatalf("dest: %q", s.last().Header.Get("Sec-Fetch-Dest"))
	}
	get(t, "GET", base+"/local-browser/tok/p.json", map[string]string{"Accept": "*/*"}, "")
	if s.last().Header.Get("Sec-Fetch-Dest") != "empty" {
		t.Fatalf("dest: %q", s.last().Header.Get("Sec-Fetch-Dest"))
	}
	// The legacy prefix is the same.
	res, body = get(t, "GET", base+"/preview/tok/a", nil, "")
	if res.StatusCode != 200 || body != "ok:/preview/tok/a" {
		t.Fatalf("legacy: %d %q", res.StatusCode, body)
	}
}

func TestFilesListenerKeepsEverythingElseOut(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	port, _ := p.Files("B")
	base := "http://127.0.0.1:" + itoa(port)
	for _, c := range []struct {
		method, path string
		host         string
		want         int
	}{
		{"GET", "/api/tasks", "", 404},
		{"GET", "/ws", "", 404},
		{"GET", "/", "", 404},
		{"GET", "/s/abcdef012345/x", "", 404},
		{"GET", "/local-browser/tok/../../api/x", "", 400},
		{"GET", "/local-browser/%2e%2e/api/x", "", 400},
		{"GET", "/local-browser/tok/%2E%2E/%2E%2E/api", "", 400},
		{"GET", "/local-browser/tok/a%5cb", "", 400},
		{"GET", "/local-browser/tok/a%00b", "", 400},
		{"GET", "//local-browser/tok/x", "", 400},
		{"POST", "/local-browser/tok/x", "", 405},
		{"PUT", "/local-browser/tok/x", "", 405},
		{"DELETE", "/local-browser/tok/x", "", 405},
		{"GET", "/local-browser/tok/x", "attacker.example:" + itoa(port), 421},
		{"GET", "/local-browser/tok/x", "localhost:" + itoa(port), 421},
		{"GET", "/local-browser/tok/x", "abc.localhost:" + itoa(port), 421},
	} {
		hdr := map[string]string{}
		if c.host != "" {
			hdr["Host"] = c.host
		}
		res, _ := rawGet(t, port, c.method, c.path, c.host)
		if res != c.want {
			t.Errorf("%s %s host=%q: got %d want %d", c.method, c.path, c.host, res, c.want)
		}
		_ = hdr
	}
	if s.count() != 0 {
		t.Fatalf("%d requests reached the server", s.count())
	}
	_ = base
}

// rawGet sends the path exactly as given (Go's client would clean some) and returns the status.
func rawGet(t *testing.T, port int, method, path, host string) (int, string) {
	t.Helper()
	c, err := net.Dial("tcp", "127.0.0.1:"+itoa(port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if host == "" {
		host = "127.0.0.1:" + itoa(port)
	}
	io.WriteString(c, method+" "+path+" HTTP/1.1\r\nHost: "+host+"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
	res, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func TestFilesListenerAnswersLikeTheServerWouldOnTheWeb(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	port, _ := p.Files("B")
	base := "http://127.0.0.1:" + itoa(port)
	// The server's own name in a redirect becomes a path on the listener; another site stays as it is.
	res, _ := get(t, "GET", base+"/local-browser/tok/redir", nil, "")
	if loc := res.Header.Get("Location"); loc != "/local-browser/tok/clip.bin" {
		t.Fatalf("location: %q", loc)
	}
	res, _ = get(t, "GET", base+"/local-browser/tok/away", nil, "")
	if loc := res.Header.Get("Location"); loc != "https://example.com/x" {
		t.Fatalf("location: %q", loc)
	}
	// Sandboxed pages fetch their own files cross-origin: the server's CORS header stays; cookies never reach the jar.
	res, _ = get(t, "GET", base+"/local-browser/tok/cors", nil, "")
	if res.Header.Get("Access-Control-Allow-Origin") != "*" || res.Header.Get("Set-Cookie") != "" {
		t.Fatalf("headers: %v", res.Header)
	}
}

func openShare(t *testing.T, p *Preview, id string) (base string, cookie *http.Cookie) {
	t.Helper()
	port, token, err := p.Share(id, "BEARER")
	if err != nil {
		t.Fatal(err)
	}
	base = "http://127.0.0.1:" + itoa(port)
	res, _ := get(t, "GET", base+"/__td/open/"+token+"?to="+url.QueryEscape("/app/index.html?x=1"), nil, "")
	if res.StatusCode != 303 || res.Header.Get("Location") != "/app/index.html?x=1" {
		t.Fatalf("open: %d %q", res.StatusCode, res.Header.Get("Location"))
	}
	cs := res.Cookies()
	if len(cs) != 1 || !cs[0].HttpOnly {
		t.Fatalf("cookie: %v", cs)
	}
	return base, cs[0]
}

const shareA = "aaaaaaaaaaaa1111"
const shareB = "bbbbbbbbbbbb2222"

func TestShareListenerNeedsTheOpenCookie(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	base, ck := openShare(t, p, shareA)
	// Without the cookie (another app on the phone) or with a wrong one: nothing reaches the server.
	if res, _ := get(t, "GET", base+"/app/index.html", nil, ""); res.StatusCode != 403 {
		t.Fatalf("no cookie: %d", res.StatusCode)
	}
	if res, _ := get(t, "GET", base+"/app/index.html", map[string]string{"Cookie": ck.Name + "=wrong"}, ""); res.StatusCode != 403 {
		t.Fatalf("wrong cookie: %d", res.StatusCode)
	}
	if res, _ := get(t, "GET", base+"/__td/open/wrong?to=/", nil, ""); res.StatusCode != 403 {
		t.Fatalf("wrong token: %d", res.StatusCode)
	}
	if s.count() != 0 {
		t.Fatalf("%d requests reached the server", s.count())
	}
	// With it: the page at the share's root goes to /s/<id>/…, with the bearer and no cookie of the phone.
	hdr := map[string]string{"Cookie": ck.Name + "=" + ck.Value + "; other=1", "Authorization": "Bearer evil"}
	res, body := get(t, "GET", base+"/app/index.html?x=1", hdr, "")
	if res.StatusCode != 200 || body != "ok:/s/"+shareA+"/app/index.html" {
		t.Fatalf("page: %d %q", res.StatusCode, body)
	}
	up := s.last()
	if up.URL.RawQuery != "x=1" || up.Header.Get("Authorization") != "Bearer BEARER" || up.Header.Get("Cookie") != "" {
		t.Fatalf("upstream: %q %q %q", up.URL.RawQuery, up.Header.Get("Authorization"), up.Header.Get("Cookie"))
	}
	if _, body = get(t, "GET", base+"/", hdr, ""); body != "ok:/s/"+shareA+"/" {
		t.Fatalf("root: %q", body)
	}
}

func TestShareOpenTargetsStayOnTheListener(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	port, token, _ := p.Share(shareA, "B")
	base := "http://127.0.0.1:" + itoa(port)
	for _, to := range []string{"//evil.example/x", "https://evil.example/", "\\\\evil", "/a\r\nSet-Cookie: x=1", "evil"} {
		res, _ := get(t, "GET", base+"/__td/open/"+token+"?to="+url.QueryEscape(to), nil, "")
		if res.StatusCode != 400 {
			t.Errorf("to=%q: %d %q", to, res.StatusCode, res.Header.Get("Location"))
		}
	}
	if res, _ := get(t, "GET", base+"/__td/open/"+token, nil, ""); res.Header.Get("Location") != "/" {
		t.Fatalf("default target: %q", res.Header.Get("Location"))
	}
}

func TestShareListenersAreIsolated(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	baseA, ckA := openShare(t, p, shareA)
	baseB, ckB := openShare(t, p, shareB)
	if baseA == baseB || ckA.Name == ckB.Name {
		t.Fatal("two shares must have their own port and cookie")
	}
	hA := map[string]string{"Cookie": ckA.Name + "=" + ckA.Value + "; " + ckB.Name + "=" + ckB.Value}
	// A's cookie does not open B (the browser sends both cookies to every port of 127.0.0.1).
	if res, _ := get(t, "GET", baseB+"/x", map[string]string{"Cookie": ckA.Name + "=" + ckA.Value}, ""); res.StatusCode != 403 {
		t.Fatalf("A's cookie on B: %d", res.StatusCode)
	}
	// With both cookies a page of share A still must not pull in B's files.
	for _, h := range []map[string]string{
		{"Sec-Fetch-Site": "same-site"}, {"Sec-Fetch-Site": "cross-site"}, {"Origin": baseA}, {"Referer": baseA + "/page.html"},
	} {
		hh := map[string]string{"Cookie": hA["Cookie"]}
		for k, v := range h {
			hh[k] = v
		}
		if res, _ := get(t, "GET", baseB+"/secret.js", hh, ""); res.StatusCode != 403 {
			t.Errorf("%v: %d", h, res.StatusCode)
		}
	}
	// B's own page may ask with its own origin, referrer and fetch metadata.
	own := map[string]string{"Cookie": ckB.Name + "=" + ckB.Value, "Sec-Fetch-Site": "same-origin", "Origin": baseB, "Referer": baseB + "/p.html"}
	if res, _ := get(t, "GET", baseB+"/secret.js", own, ""); res.StatusCode != 200 {
		t.Fatalf("own origin: %d", res.StatusCode)
	}
	// The app's own navigation (Sec-Fetch-Site: none) works.
	if res, _ := get(t, "GET", baseB+"/p.html", map[string]string{"Cookie": ckB.Name + "=" + ckB.Value, "Sec-Fetch-Site": "none"}, ""); res.StatusCode != 200 {
		t.Fatalf("navigation: %d", res.StatusCode)
	}
	// A top-level navigation counts even when the browser calls it cross-site (an app started it), but a script, a
	// fetch or a frame of another share never does.
	nav := map[string]string{"Cookie": ckB.Name + "=" + ckB.Value, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"}
	if res, _ := get(t, "GET", baseB+"/p.html", nav, ""); res.StatusCode != 200 {
		t.Fatalf("cross-site document navigation: %d", res.StatusCode)
	}
	for _, dest := range []string{"script", "iframe", "empty", "image"} {
		bad := map[string]string{"Cookie": nav["Cookie"], "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": dest}
		if dest == "empty" || dest == "image" {
			bad["Sec-Fetch-Mode"] = "no-cors"
		}
		if res, _ := get(t, "GET", baseB+"/secret.js", bad, ""); res.StatusCode != 403 {
			t.Errorf("cross-site %s: %d", dest, res.StatusCode)
		}
	}
	// Cookies of the page's server session are kept per share and never reach the web view.
	cA := map[string]string{"Cookie": ckA.Name + "=" + ckA.Value}
	cB := map[string]string{"Cookie": ckB.Name + "=" + ckB.Value}
	res, _ := get(t, "GET", baseA+"/setcookie", cA, "")
	if res.Header.Get("Set-Cookie") != "" || res.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("share answer leaks: %v", res.Header)
	}
	if _, body := get(t, "POST", baseA+"/echo", cA, "hi"); !strings.HasPrefix(body, "POST:hi:sess=") {
		t.Fatalf("A does not send its session: %q", body)
	}
	if _, body := get(t, "POST", baseB+"/echo", cB, "yo"); body != "POST:yo:" {
		t.Fatalf("B got A's cookie: %q", body)
	}
}

func TestShareKeepsCookiesWithPathSecureAndDomain(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	base, ck := openShare(t, p, shareA)
	c := map[string]string{"Cookie": ck.Name + "=" + ck.Value}
	get(t, "GET", base+"/app/setscoped", c, "")
	// A cookie of Path=/app, a Secure one and one with Domain=127.0.0.1 come back as the server's own session does.
	_, inApp := get(t, "POST", base+"/app/echo", c, "x")
	for _, name := range []string{"scoped=1", "secure=1", "dom=1"} {
		if !strings.Contains(inApp, name) {
			t.Errorf("/app/echo lost %s: %q", name, inApp)
		}
	}
	// The Path=/app cookie stays out of other paths.
	_, elsewhere := get(t, "POST", base+"/other/echo", c, "x")
	if strings.Contains(elsewhere, "scoped=") {
		t.Errorf("/other/echo got the Path=/app cookie: %q", elsewhere)
	}
	for _, name := range []string{"secure=1", "dom=1"} {
		if !strings.Contains(elsewhere, name) {
			t.Errorf("/other/echo lost %s: %q", name, elsewhere)
		}
	}
}

func TestShareForwardsBodiesMethodsAndWebSockets(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	base, ck := openShare(t, p, shareA)
	h := map[string]string{"Cookie": ck.Name + "=" + ck.Value, "Content-Type": "application/json"}
	for _, m := range []string{"POST", "PUT", "PATCH", "DELETE"} {
		if _, body := get(t, m, base+"/echo", h, `{"a":1}`); !strings.HasPrefix(body, m+`:{"a":1}`) {
			t.Fatalf("%s: %q", m, body)
		}
	}
	if res, _ := get(t, "CONNECT", base+"/echo", h, ""); res.StatusCode == 200 {
		t.Fatalf("CONNECT went through")
	}
	// WebSocket (a dev server's live reload): the upgrade goes through and the bytes flow both ways.
	c, err := net.Dial("tcp", strings.TrimPrefix(base, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	io.WriteString(c, "GET /ws HTTP/1.1\r\nHost: "+strings.TrimPrefix(base, "http://")+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\nCookie: "+ck.Name+"="+ck.Value+"\r\n\r\n")
	br := bufio.NewReader(c)
	res, err := http.ReadResponse(br, nil)
	if err != nil || res.StatusCode != 101 {
		t.Fatalf("upgrade: %v %v", res, err)
	}
	io.WriteString(c, "ping\n")
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if line, _ := br.ReadString('\n'); line != "echo:ping\n" {
		t.Fatalf("ws: %q", line)
	}
}

func TestShareIDsAndLifecycle(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	for _, bad := range []string{"", "short", "ZZZZZZZZZZZZ", "../etc/passwd0000", strings.Repeat("a", 33), "aaaaaaaaaaaa/1"} {
		if _, _, err := p.Share(bad, "b"); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
	port1, tok1, _ := p.Share(shareA, "b")
	port2, tok2, _ := p.Share(shareA, "b2")
	if port1 != port2 || tok1 != tok2 {
		t.Fatal("a second call must return the same listener")
	}
	p.CloseShare(shareA)
	if c, err := net.DialTimeout("tcp", "127.0.0.1:"+itoa(port1), time.Second); err == nil {
		c.Close()
		t.Fatal("the listener of a closed share still answers")
	}
	port3, tok3, _ := p.Share(shareA, "b")
	if tok3 == tok1 {
		t.Fatal("a reopened share must get a new token")
	}
	_ = port3
	fp, _ := p.Files("b")
	p.Close()
	if c, err := net.DialTimeout("tcp", "127.0.0.1:"+itoa(fp), time.Second); err == nil {
		c.Close()
		t.Fatal("Close left the files listener open")
	}
	if _, err := p.Files("b"); err != nil { // the person pairs again
		t.Fatal(err)
	}
}

func TestListenersOnLoopbackOnly(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	port, _ := p.Files("b")
	sp, _, _ := p.Share(shareA, "b")
	for _, pt := range []int{port, sp} {
		p.mu.Lock()
		var addr string
		if pt == port {
			addr = p.files.ln.Addr().String()
		} else {
			addr = p.shares[shareA].ln.Addr().String()
		}
		p.mu.Unlock()
		if !strings.HasPrefix(addr, "127.0.0.1:") {
			t.Fatalf("listens on %s", addr)
		}
	}
}

func TestNodeGoneAndBack(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	var mu sync.Mutex
	var n *Node
	p := NewPreview(func() *Node { mu.Lock(); defer mu.Unlock(); return n })
	t.Cleanup(p.Close)
	port, _ := p.Files("b")
	base := "http://127.0.0.1:" + itoa(port)
	// No node (the app in the background): 502 with the network's error header, the port stays.
	res, _ := get(t, "GET", base+"/local-browser/tok/a", nil, "")
	if res.StatusCode != 502 || res.Header.Get(ErrorHeader) != "unreachable" {
		t.Fatalf("no node: %d %q", res.StatusCode, res.Header.Get(ErrorHeader))
	}
	mu.Lock()
	n = &Node{transport: &http.Transport{}, target: addrOf(srv)}
	mu.Unlock()
	if res, body := get(t, "GET", base+"/local-browser/tok/a", nil, ""); res.StatusCode != 200 || body != "ok:/local-browser/tok/a" {
		t.Fatalf("node back: %d %q", res.StatusCode, body)
	}
	// A node the coordination server removed.
	n.removed.Store(true)
	res, _ = get(t, "GET", base+"/local-browser/tok/a", nil, "")
	if res.StatusCode != 502 || res.Header.Get(ErrorHeader) != "removed" {
		t.Fatalf("removed: %d %q", res.StatusCode, res.Header.Get(ErrorHeader))
	}
}

func itoa(n int) string { return strconv.Itoa(n) }

// A page that is closed or scrolled away drops its connection: the request to the server must stop too, else a
// video the person left keeps streaming over the mesh.
func TestClientGoneStopsTheServerRequest(t *testing.T) {
	stopped := make(chan struct{})
	started := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		close(started)
		for {
			select {
			case <-r.Context().Done():
				close(stopped)
				return
			case <-time.After(10 * time.Millisecond):
				w.Write([]byte(strings.Repeat("x", 4096)))
				w.(http.Flusher).Flush()
			}
		}
	}))
	defer up.Close()
	p := previewFor(t, strings.TrimPrefix(up.URL, "http://"))
	port, _ := p.Files("b")
	c, err := net.Dial("tcp", "127.0.0.1:"+itoa(port))
	if err != nil {
		t.Fatal(err)
	}
	io.WriteString(c, "GET /local-browser/t/v.mp4 HTTP/1.1\r\nHost: 127.0.0.1:"+itoa(port)+"\r\n\r\n")
	<-started
	br := bufio.NewReader(c)
	if _, err := http.ReadResponse(br, nil); err != nil {
		t.Fatal(err)
	}
	c.Close()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("the server request went on after the page left")
	}
}

func TestBigBodiesParallelRequestsAndEncodedPaths(t *testing.T) {
	big := []byte(strings.Repeat("0123456789abcdef", 1<<20)) // 16 MB
	var s seen
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.add(r)
		if r.URL.Path == "/local-browser/tok/big.bin" {
			http.ServeContent(w, r, "big.bin", time.Time{}, strings.NewReader(string(big)))
			return
		}
		io.WriteString(w, r.URL.EscapedPath()+"?"+r.URL.RawQuery)
	}))
	defer up.Close()
	p := previewFor(t, strings.TrimPrefix(up.URL, "http://"))
	port, _ := p.Files("b")
	base := "http://127.0.0.1:" + itoa(port)
	// Whole file, open-ended range, a range past the end.
	if res, body := get(t, "GET", base+"/local-browser/tok/big.bin", nil, ""); res.StatusCode != 200 || len(body) != len(big) || body != string(big) {
		t.Fatalf("whole: %d %d", res.StatusCode, len(body))
	}
	if res, body := get(t, "GET", base+"/local-browser/tok/big.bin", map[string]string{"Range": "bytes=16777000-"}, ""); res.StatusCode != 206 || len(body) != len(big)-16777000 {
		t.Fatalf("open range: %d %d", res.StatusCode, len(body))
	}
	if res, _ := get(t, "GET", base+"/local-browser/tok/big.bin", map[string]string{"Range": "bytes=99999999-"}, ""); res.StatusCode != 416 {
		t.Fatalf("past end: %d", res.StatusCode)
	}
	// Encoded characters reach the server as they came (a space, an encoded slash, unicode, a query).
	for _, path := range []string{"/local-browser/tok/a%20b.txt", "/local-browser/tok/a%2Fb.txt", "/local-browser/tok/%C3%A4%20%E2%82%AC.txt", "/local-browser/tok/x.txt?a=1&b=%26%3D&c"} {
		want := path
		if !strings.Contains(path, "?") {
			want += "?"
		}
		if _, body := get(t, "GET", base+path, nil, ""); body != want {
			t.Errorf("%s: server saw %q", path, body)
		}
	}
	// Many at once, like a page with a hundred pictures.
	var wg sync.WaitGroup
	errs := make(chan string, 100)
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			path := "/local-browser/tok/f" + itoa(i)
			req, _ := http.NewRequest("GET", base+path, nil)
			res, err := client.Do(req)
			if err != nil {
				errs <- err.Error()
				return
			}
			b, _ := io.ReadAll(res.Body)
			res.Body.Close()
			if res.StatusCode != 200 || string(b) != path+"?" {
				errs <- path + " -> " + string(b)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Error(e)
	}
}

func TestShareKeepsEncodedPathsAndNeverEscapesItsPrefix(t *testing.T) {
	var s seen
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.add(r)
		io.WriteString(w, r.URL.EscapedPath())
	}))
	defer up.Close()
	p := previewFor(t, strings.TrimPrefix(up.URL, "http://"))
	base, ck := openShare(t, p, shareA)
	h := map[string]string{"Cookie": ck.Name + "=" + ck.Value}
	for _, path := range []string{"/a%2Fb", "/%C3%A4", "/sp%20ace/x.js", "/api/tasks", "/local-browser/tok/a", "/__td/x"} {
		if _, body := get(t, "GET", base+path, h, ""); body != "/s/"+shareA+path {
			t.Errorf("%s: server saw %q", path, body)
		}
	}
	// Whatever the page asks for, the server only ever sees /s/<its own id>/…: /api/tasks above arrived as
	// /s/<id>/api/tasks, a path of the shared app, never Dreamshift's own API.
	for _, path := range []string{"/../api/tasks", "/%2e%2e/api/tasks", "/a/../../api"} {
		if code, _ := rawGetCookie(t, base, path, ck); code != 400 {
			t.Errorf("%s: %d", path, code)
		}
	}
}

func rawGetCookie(t *testing.T, base, path string, ck *http.Cookie) (int, string) {
	t.Helper()
	addr := strings.TrimPrefix(base, "http://")
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	io.WriteString(c, "GET "+path+" HTTP/1.1\r\nHost: "+addr+"\r\nCookie: "+ck.Name+"="+ck.Value+"\r\nConnection: close\r\n\r\n")
	res, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// iOS closes a suspended app's listening sockets; the web view then only says "could not connect". Asking again must
// bring the listener back, on the same port when it is free (the share keeps its token and cookie).
func TestListenerRevivesWhenTheSystemClosedItsSocket(t *testing.T) {
	var s seen
	srv := fakeServer(t, &s)
	p := previewFor(t, addrOf(srv))
	id := "aaaaaaaaaaaa1111"

	port, _ := p.Files("b")
	sport, tok, _ := p.Share(id, "b")
	_ = p.files.ln.Close() // the system closes the sockets under the running servers
	_ = p.shares[id].ln.Close()
	time.Sleep(50 * time.Millisecond)

	port2, err := p.Files("b")
	if err != nil || port2 != port {
		t.Fatalf("files after the close: port %d (was %d), %v", port2, port, err)
	}
	if res, body := get(t, "GET", "http://127.0.0.1:"+itoa(port2)+"/local-browser/tok/a", nil, ""); res.StatusCode != 200 || body != "ok:/local-browser/tok/a" {
		t.Fatalf("files answer after the revive: %d %q", res.StatusCode, body)
	}
	sport2, tok2, err := p.Share(id, "b")
	if err != nil || sport2 != sport || tok2 != tok {
		t.Fatalf("share after the close: %d/%q (was %d/%q), %v", sport2, tok2, sport, tok, err)
	}
	res, _ := get(t, "GET", "http://127.0.0.1:"+itoa(sport2)+previewOpenPath+tok2+"?to=/", nil, "")
	if res.StatusCode != 303 {
		t.Fatalf("share open after the revive: %d", res.StatusCode)
	}

	// A taken port: a new one, and the answer says so (the app loads the new address).
	_ = p.files.ln.Close()
	time.Sleep(50 * time.Millisecond)
	hog, err := net.Listen("tcp", "127.0.0.1:"+itoa(port))
	if err != nil {
		t.Skip("port was taken at once")
	}
	defer hog.Close()
	port3, err := p.Files("b")
	if err != nil || port3 == port {
		t.Fatalf("files with the port taken: %d (old %d), %v", port3, port, err)
	}
	if res, _ := get(t, "GET", "http://127.0.0.1:"+itoa(port3)+"/local-browser/tok/a", nil, ""); res.StatusCode != 200 {
		t.Fatalf("files on the new port: %d", res.StatusCode)
	}
}
