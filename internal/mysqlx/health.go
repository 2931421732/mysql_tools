package mysqlx

import (
	"context"
	"database/sql/driver"
	"errors"
	"io"
	"net"
	"strings"
	"syscall"

	"github.com/go-sql-driver/mysql"
)

// ErrSessionClosed marks a Session object that has been explicitly closed or
// evicted. It is distinct from a lost network connection: callers may recover
// by opening the current shared session without forcing a database reconnect.
var ErrSessionClosed = errors.New("session is closed")

// IsSessionClosed reports whether err refers to an already closed Session.
func IsSessionClosed(err error) bool { return errors.Is(err, ErrSessionClosed) }

// IsConnectionLost reports whether err looks like a dead MySQL socket. The
// classification is deliberately conservative so query syntax errors never
// trigger a reconnect or a retry.
func IsConnectionLost(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if errors.Is(err, driver.ErrBadConn) || errors.Is(err, mysql.ErrInvalidConn) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, net.ErrClosed) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE) {
		return true
	}
	var ne net.Error
	if errors.As(err, &ne) {
		return true
	}
	msg := strings.ToLower(err.Error())
	for _, needle := range []string{
		"connection is already closed",
		"invalid connection",
		"bad connection",
		"broken pipe",
		"connection reset by peer",
		"use of closed network connection",
		"unexpected eof",
		"network is unreachable",
		"no route to host",
		"connection refused",
		"i/o timeout",
		"connection timed out",
		"server has gone away",
		"lost connection to mysql server",
		"mysql server has gone away",
	} {
		if strings.Contains(msg, needle) {
			return true
		}
	}
	return false
}

// Healthy performs a short serialized ping. If another operation currently
// owns the session's single connection, it skips the probe instead of
// interrupting a valid long-running query.
func (s *Session) Healthy(ctx context.Context) bool {
	if s == nil {
		return false
	}
	if !s.runMu.TryLock() {
		return true
	}
	defer s.runMu.Unlock()
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed || s.conn == nil {
		return false
	}
	return s.conn.PingContext(ctx) == nil
}
