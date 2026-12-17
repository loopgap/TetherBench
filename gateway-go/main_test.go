package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type queuedListener struct {
	connections chan net.Conn
}

type failedListener struct {
	err error
}

type serverResult struct {
	shutdownErr error
	serveErr    error
}

func (l failedListener) Accept() (net.Conn, error) { return nil, l.err }
func (l failedListener) Close() error              { return nil }
func (l failedListener) Addr() net.Addr            { return testAddr("failed") }

func (l *queuedListener) Accept() (net.Conn, error) {
	conn, ok := <-l.connections
	if !ok {
		return nil, net.ErrClosed
	}
	return conn, nil
}

func (l *queuedListener) Close() error {
	return nil
}

func (l *queuedListener) Addr() net.Addr {
	return testAddr("queued")
}

type testAddr string

func (a testAddr) Network() string { return "test" }
func (a testAddr) String() string  { return string(a) }

func TestRequestLimiterEnforcesCapacityAndReleasesSlots(t *testing.T) {
	limiter := newRequestLimiter(maxRequests)
	for i := 0; i < maxRequests; i++ {
		if !limiter.tryAcquire() {
			t.Fatalf("request %d was rejected below capacity", i+1)
		}
	}
	if limiter.tryAcquire() {
		t.Fatal("request above capacity was admitted")
	}
	limiter.release()
	if !limiter.tryAcquire() {
		t.Fatal("released request slot was not reusable")
	}
	for i := 0; i < maxRequests; i++ {
		limiter.release()
	}
}

func TestBoundaryRequiresOriginToMatchRequestHost(t *testing.T) {
	g := &gateway{allowedHosts: []string{"127.0.0.1:4175", "localhost:4175"}}
	for _, test := range []struct {
		name    string
		host    string
		origins []string
		want403 bool
	}{
		{name: "missing", host: "127.0.0.1:4175"},
		{name: "matching IP", host: "127.0.0.1:4175", origins: []string{"http://127.0.0.1:4175"}},
		{name: "matching localhost", host: "localhost:4175", origins: []string{"http://localhost:4175"}},
		{name: "different alias", host: "127.0.0.1:4175", origins: []string{"http://localhost:4175"}, want403: true},
		{name: "empty", host: "127.0.0.1:4175", origins: []string{""}, want403: true},
		{name: "duplicate", host: "127.0.0.1:4175", origins: []string{"http://127.0.0.1:4175", "http://127.0.0.1:4175"}, want403: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := &http.Request{Host: test.host, Header: http.Header{"Origin": test.origins}}
			err := g.boundary(r)
			if test.want403 {
				if err == nil || err.status != 403 || err.code != "origin_not_allowed" {
					t.Fatalf("boundary() = %v, want 403 origin_not_allowed", err)
				}
			} else if err != nil {
				t.Fatalf("boundary() = %v, want no error", err)
			}
		})
	}
}

func TestPendingExchangeRejectsRevokedSession(t *testing.T) {
	for _, path := range []string{"/api/v1/sessions/lease", "/api/v1/devices/probe"} {
		t.Run(path, func(t *testing.T) {
			g := &gateway{
				devices:  map[string]*device{"probe": {id: "probe", sessionID: "lease"}},
				order:    []string{"probe"},
				sessions: map[string]*session{"lease": {id: "lease", deviceID: "probe"}},
				requests: newRequestLimiter(maxRequests),
			}
			server := httptest.NewUnstartedServer(g)
			g.allowedHosts = []string{server.Listener.Addr().String()}
			server.Start()
			defer server.Close()

			connection, err := net.Dial("tcp", server.Listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer connection.Close()
			if err := connection.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
				t.Fatal(err)
			}
			payload := `{"data":"pending exchange"}`
			_, err = fmt.Fprintf(connection, "POST /api/v1/sessions/lease/exchange HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n", server.Listener.Addr(), len(payload))
			if err != nil {
				t.Fatal(err)
			}
			reader := bufio.NewReader(connection)
			response, err := http.ReadResponse(reader, &http.Request{Method: http.MethodPost})
			if err != nil {
				t.Fatal(err)
			}
			response.Body.Close()
			if response.StatusCode != 100 {
				t.Fatalf("body-read barrier = %d, want 100", response.StatusCode)
			}

			request, err := http.NewRequest(http.MethodDelete, server.URL+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			revoked, err := server.Client().Do(request)
			if err != nil {
				t.Fatal(err)
			}
			io.Copy(io.Discard, revoked.Body)
			revoked.Body.Close()
			if revoked.StatusCode != 200 {
				t.Fatalf("revocation = %d, want 200", revoked.StatusCode)
			}

			if _, err := io.WriteString(connection, payload); err != nil {
				t.Fatal(err)
			}
			response, err = http.ReadResponse(reader, &http.Request{Method: http.MethodPost})
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			body, err := io.ReadAll(response.Body)
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != 404 || !strings.Contains(string(body), `"code":"session_not_found"`) {
				t.Fatalf("pending exchange = %d %s, want 404 session_not_found", response.StatusCode, body)
			}
			g.mu.Lock()
			remaining := len(g.sessions)
			g.mu.Unlock()
			if remaining != 0 {
				t.Fatalf("revoked session returned: %d sessions", remaining)
			}
		})
	}
}

func TestGatewayExitCodeReportsShutdownAndServeFailures(t *testing.T) {
	tests := []struct {
		name        string
		shutdownErr error
		serveErr    error
		want        int
	}{
		{name: "graceful shutdown", serveErr: http.ErrServerClosed, want: 0},
		{name: "shutdown timeout", shutdownErr: context.DeadlineExceeded, serveErr: http.ErrServerClosed, want: 1},
		{name: "serve failure", serveErr: errors.New("listener failed"), want: 1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := gatewayExitCode(test.shutdownErr, test.serveErr); got != test.want {
				t.Fatalf("gatewayExitCode() = %d, want %d", got, test.want)
			}
		})
	}
}

func TestServeFailureReturnsWithoutSignal(t *testing.T) {
	serveFailure := errors.New("listener failed")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	completed := make(chan serverResult, 1)
	go func() {
		shutdownErr, serveErr := serveUntilStopped(ctx, &http.Server{}, failedListener{err: serveFailure}, time.Second)
		completed <- serverResult{shutdownErr: shutdownErr, serveErr: serveErr}
	}()

	select {
	case got := <-completed:
		if got.shutdownErr != nil {
			t.Fatalf("unexpected shutdown error: %v", got.shutdownErr)
		}
		if !errors.Is(got.serveErr, serveFailure) {
			t.Fatalf("serve error = %v, want %v", got.serveErr, serveFailure)
		}
		if code := gatewayExitCode(got.shutdownErr, got.serveErr); code == 0 {
			t.Fatal("listener failure returned a successful exit code")
		}
	case <-time.After(time.Second):
		t.Fatal("Serve failure did not return without a shutdown signal")
	}
}

func TestServeUntilStoppedGracefullyShutsDown(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cancel()
	completed := make(chan serverResult, 1)
	go func() {
		shutdownErr, serveErr := serveUntilStopped(ctx, &http.Server{}, listener, time.Second)
		completed <- serverResult{shutdownErr: shutdownErr, serveErr: serveErr}
	}()

	select {
	case got := <-completed:
		if got.shutdownErr != nil {
			t.Fatalf("graceful shutdown error: %v", got.shutdownErr)
		}
		if !errors.Is(got.serveErr, http.ErrServerClosed) {
			t.Fatalf("serve error = %v, want %v", got.serveErr, http.ErrServerClosed)
		}
		if code := gatewayExitCode(got.shutdownErr, got.serveErr); code != 0 {
			t.Fatalf("graceful shutdown exit code = %d, want 0", code)
		}
	case <-time.After(time.Second):
		t.Fatal("graceful shutdown did not complete")
	}
}

func TestServeUntilStoppedClosesActiveConnectionsAfterTimeout(t *testing.T) {
	requestStarted := make(chan struct{})
	requestCanceled := make(chan struct{})
	srv := &http.Server{Handler: http.HandlerFunc(func(_ http.ResponseWriter, request *http.Request) {
		close(requestStarted)
		<-request.Context().Done()
		close(requestCanceled)
	})}
	defer srv.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	completed := make(chan serverResult, 1)
	go func() {
		shutdownErr, serveErr := serveUntilStopped(ctx, srv, listener, 20*time.Millisecond)
		completed <- serverResult{shutdownErr: shutdownErr, serveErr: serveErr}
	}()

	clientResult := make(chan error, 1)
	go func() {
		response, requestErr := http.Get("http://" + listener.Addr().String())
		if response != nil {
			_ = response.Body.Close()
		}
		clientResult <- requestErr
	}()

	select {
	case <-requestStarted:
	case <-time.After(time.Second):
		t.Fatal("request did not reach the handler")
	}
	cancel()

	select {
	case got := <-completed:
		if !errors.Is(got.shutdownErr, context.DeadlineExceeded) {
			t.Fatalf("shutdown error = %v, want deadline exceeded", got.shutdownErr)
		}
		if !errors.Is(got.serveErr, http.ErrServerClosed) {
			t.Fatalf("serve error = %v, want %v", got.serveErr, http.ErrServerClosed)
		}
		if code := gatewayExitCode(got.shutdownErr, got.serveErr); code != 1 {
			t.Fatalf("timeout exit code = %d, want 1", code)
		}
	case <-time.After(time.Second):
		t.Fatal("server did not return after the shutdown timeout")
	}
	select {
	case <-requestCanceled:
	case <-time.After(time.Second):
		t.Fatal("active request was not canceled after shutdown timeout")
	}
	select {
	case <-clientResult:
	case <-time.After(time.Second):
		t.Fatal("client connection remained active after shutdown timeout")
	}
}

func TestLimitedListenerClosesOverflowAndReleasesSlot(t *testing.T) {
	listener := &queuedListener{connections: make(chan net.Conn, 3)}
	limited := limitConnections(listener, 1)

	firstServer, firstClient := net.Pipe()
	listener.connections <- firstServer
	first, err := limited.Accept()
	if err != nil {
		t.Fatal(err)
	}

	secondServer, secondClient := net.Pipe()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, acceptErr := limited.Accept()
		if acceptErr != nil {
			accepted <- nil
			return
		}
		accepted <- conn
	}()
	listener.connections <- secondServer
	_ = secondClient.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := secondClient.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("overflow connection read error = %v, want EOF", err)
	}

	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	thirdServer, thirdClient := net.Pipe()
	listener.connections <- thirdServer
	var third net.Conn
	select {
	case third = <-accepted:
	case <-time.After(time.Second):
		t.Fatal("listener did not accept a connection after a slot was released")
	}
	if third == nil {
		t.Fatal("listener returned no connection after overflow")
	}
	_ = third.Close()
	_ = firstClient.Close()
	_ = secondClient.Close()
	_ = thirdClient.Close()
	_ = listener.Close()
}

func TestLimitedConnCloseWriteSendsEOFAndCloseReleasesSlot(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	accepted := make(chan net.Conn, 1)
	acceptErr := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			acceptErr <- err
			return
		}
		accepted <- conn
	}()

	client, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	var server net.Conn
	select {
	case server = <-accepted:
	case err := <-acceptErr:
		t.Fatalf("accept TCP connection: %v", err)
	case <-time.After(time.Second):
		t.Fatal("timed out accepting TCP connection")
	}
	defer server.Close()

	slots := make(chan struct{}, 1)
	slots <- struct{}{}
	limited := &limitedConn{Conn: server, slots: slots}
	var halfCloser interface{ CloseWrite() error } = limited
	if err := halfCloser.CloseWrite(); err != nil {
		t.Fatalf("CloseWrite: %v", err)
	}

	_ = client.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := io.ReadAll(client); err != nil {
		t.Fatalf("read after CloseWrite: %v", err)
	}
	if len(slots) != 1 {
		t.Fatal("CloseWrite released the connection slot before Close")
	}

	if err := limited.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if len(slots) != 0 {
		t.Fatal("Close did not release the connection slot")
	}
}
