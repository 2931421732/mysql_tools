//go:build !windows

package mysqlx

import (
	"errors"
	"io"
	"net"
	"os"
)

func dialSSHAgent() (io.ReadWriteCloser, error) {
	sock := os.Getenv("SSH_AUTH_SOCK")
	if sock == "" {
		return nil, errors.New("SSH_AUTH_SOCK is not set")
	}
	return net.Dial("unix", sock)
}
