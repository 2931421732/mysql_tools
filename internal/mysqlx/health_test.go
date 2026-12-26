package mysqlx

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"testing"

	"github.com/go-sql-driver/mysql"
)

func TestIsConnectionLost(t *testing.T) {
	lost := []error{
		driver.ErrBadConn,
		mysql.ErrInvalidConn,
		errors.New("connection is already closed"),
		errors.New("read tcp: broken pipe"),
		fmt.Errorf("wrapped: %w", mysql.ErrInvalidConn),
	}
	for _, err := range lost {
		if !IsConnectionLost(err) {
			t.Fatalf("expected connection-lost: %v", err)
		}
	}
	notLost := []error{
		nil,
		errors.New("Unknown column 'x' in 'field list'"),
		context.Canceled,
		context.DeadlineExceeded,
		ErrSessionClosed,
	}
	for _, err := range notLost {
		if IsConnectionLost(err) {
			t.Fatalf("unexpected connection-lost: %v", err)
		}
	}
	if !IsSessionClosed(fmt.Errorf("wrapped: %w", ErrSessionClosed)) {
		t.Fatal("wrapped ErrSessionClosed should be classified")
	}
	if IsSessionClosed(errors.New("session is closed")) {
		t.Fatal("plain string should not be classified as ErrSessionClosed")
	}
}
