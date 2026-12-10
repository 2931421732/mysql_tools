//go:build windows

package mysqlx

import (
	"errors"
	"io"
	"os"

	"golang.org/x/sys/windows"
)

// dialSSHAgent connects to the Windows OpenSSH agent, which listens on a named
// pipe instead of a unix socket.
func dialSSHAgent() (io.ReadWriteCloser, error) {
	name, err := windows.UTF16PtrFromString(`\\.\pipe\openssh-ssh-agent`)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return nil, errors.New("ssh-agent 未运行：请启用 Windows 的 OpenSSH Authentication Agent 服务，或改用私钥/密码")
	}
	return os.NewFile(uintptr(h), "openssh-ssh-agent"), nil
}
