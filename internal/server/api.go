package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"navmini/internal/config"
	"navmini/internal/mysqlx"
)

func (s *Server) handlePing(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"version": s.version,
		"uptime":  time.Since(s.started).Seconds(),
	})
}

func (s *Server) handleState(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"app": map[string]any{
			"name":    "NavMini",
			"version": s.version,
			"home":    s.store.Home(),
		},
		"connections": s.store.Connections(),
		"settings":    s.store.GetSettings(),
	})
}

func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var v config.Settings
	if err := decodeJSON(r, &v); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if err := s.store.SaveSettings(v); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, s.store.GetSettings())
}

type connectionPayload struct {
	config.Connection
	Password           string `json:"password"`
	SSHPassword        string `json:"sshPassword"`
	SSHPassphrase      string `json:"sshPassphrase"`
	ClearPassword      bool   `json:"clearPassword"`
	ClearSSHPassword   bool   `json:"clearSSHPassword"`
	ClearSSHPassphrase bool   `json:"clearSSHPassphrase"`
}

func (p connectionPayload) toConnection() config.Connection {
	c := p.Connection
	if p.Password != "" {
		c.Password = p.Password
	}
	if p.SSHPassword != "" {
		c.SSH.Password = p.SSHPassword
	}
	if p.SSHPassphrase != "" {
		c.SSH.Passphrase = p.SSHPassphrase
	}
	c.ClearPassword = p.ClearPassword
	c.ClearSSHPassword = p.ClearSSHPassword
	c.ClearSSHPassphrase = p.ClearSSHPassphrase
	return c
}

func (s *Server) handleSaveConnection(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var payload connectionPayload
	if err := decodeJSON(r, &payload); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	out, err := s.store.Upsert(payload.toConnection())
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleDeleteConnection(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		ID string `json:"id"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if err := s.store.Delete(req.ID); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// resolveConnectionSecrets fills saved secrets for "test connection" and
// database discovery without ever returning those secrets to the browser.
func (s *Server) resolveConnectionSecrets(in *config.Connection) {
	if in.Password != "" || in.ID == "" {
		return
	}
	if saved, ok := s.store.Raw(in.ID); ok {
		in.Password = saved.Password
		if in.SSH.Password == "" {
			in.SSH.Password = saved.SSH.Password
		}
		if in.SSH.Passphrase == "" {
			in.SSH.Passphrase = saved.SSH.Passphrase
		}
	}
}

func (s *Server) handleTestConnection(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var payload connectionPayload
	if err := decodeJSON(r, &payload); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	in := payload.toConnection()
	s.resolveConnectionSecrets(&in)
	started := time.Now()
	// Use a dedicated session: testing/editing a connection must never touch
	// the shared session used by open tabs.
	sess, err := s.mgr.OpenDedicated(in, "")
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	info := sess.ServerInfo()
	s.mgr.Close(sess.ID)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"server":  info,
		"latency": time.Since(started).Milliseconds(),
	})
}

// handleConnectionDatabases lists databases for the unsaved connection form.
// It opens a dedicated, short-lived session and never saves connection data.
func (s *Server) handleConnectionDatabases(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var payload connectionPayload
	if err := decodeJSON(r, &payload); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	in := payload.toConnection()
	if in.Host == "" || in.User == "" {
		fail(w, http.StatusBadRequest, errors.New("host and user are required"))
		return
	}
	s.resolveConnectionSecrets(&in)
	started := time.Now()
	sess, err := s.mgr.OpenDedicated(in, "")
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	defer s.mgr.Close(sess.ID)
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	dbs, err := sess.Databases(ctx)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"databases": dbs,
		"server":    sess.ServerInfo(),
		"latency":   time.Since(started).Milliseconds(),
	})
}

func (s *Server) handleReconnectSession(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		ConnectionID string `json:"connectionId"`
		Database     string `json:"database"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	conn, ok := s.store.Raw(req.ConnectionID)
	if !ok {
		fail(w, http.StatusNotFound, errors.New("connection not found"))
		return
	}
	sess, err := s.mgr.Reconnect(conn, req.Database)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, sess.View())
}

func (s *Server) handleOpenSession(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		ConnectionID string `json:"connectionId"`
		Database     string `json:"database"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	conn, ok := s.store.Raw(req.ConnectionID)
	if !ok {
		fail(w, http.StatusNotFound, errors.New("connection not found"))
		return
	}
	sess, err := s.mgr.Open(conn, req.Database)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	// Opening a new tab can hit an existing shared session whose socket died
	// while the app was idle (VPN, sleep, network switch). Check it cheaply and
	// force a fresh session before handing it to the client.
	pingCtx, pingCancel := context.WithTimeout(r.Context(), 2*time.Second)
	healthy := sess.Healthy(pingCtx)
	pingCancel()
	if !healthy {
		sess, err = s.mgr.Reconnect(conn, req.Database)
		if err != nil {
			fail(w, http.StatusBadGateway, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, sess.View())
}

func (s *Server) handleCloseSession(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	s.mgr.Close(req.Session)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleDatabases(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.sessionFromQuery(w, r)
	if !ok {
		return
	}
	dbs, err := sess.Databases(r.Context())
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, dbs)
}

func (s *Server) handleObjects(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.sessionFromQuery(w, r)
	if !ok {
		return
	}
	db := r.URL.Query().Get("db")
	if db == "" {
		fail(w, http.StatusBadRequest, errors.New("db is required"))
		return
	}
	objs, err := sess.Objects(r.Context(), db)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, objs)
}

func (s *Server) handleTable(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.sessionFromQuery(w, r)
	if !ok {
		return
	}
	db, table := r.URL.Query().Get("db"), r.URL.Query().Get("table")
	if db == "" || table == "" {
		fail(w, http.StatusBadRequest, errors.New("db and table are required"))
		return
	}
	detail, err := sess.TableDetail(r.Context(), db, table)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleQuery(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session  string `json:"session"`
		SQL      string `json:"sql"`
		Database string `json:"database"`
		MaxRows  int    `json:"maxRows"`
		Offset   int    `json:"offset"`
		QueryID  string `json:"queryId"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	if req.MaxRows <= 0 {
		req.MaxRows = s.store.GetSettings().MaxRows
	}
	started := time.Now()
	results, runErr := sess.Run(r.Context(), req.QueryID, req.Database, req.SQL, req.MaxRows, req.Offset)
	elapsed := time.Since(started).Milliseconds()
	if results == nil {
		results = []mysqlx.ResultSet{}
	}

	rows := 0
	for _, rs := range results {
		rows += rs.RowCount
	}
	if strings.TrimSpace(req.SQL) != "" {
		s.store.AddHistory(config.HistoryEntry{
			SQL:      truncate(req.SQL, 4000),
			ConnName: sess.Conn.DisplayName(),
			Database: req.Database,
			Success:  runErr == nil,
			Rows:     rows,
			Millis:   elapsed,
		})
	}

	if runErr != nil && (mysqlx.IsConnectionLost(runErr) || mysqlx.IsSessionClosed(runErr)) {
		fail(w, http.StatusBadGateway, runErr)
		return
	}
	payload := map[string]any{
		"results":  results,
		"duration": elapsed,
	}
	if runErr != nil {
		payload["error"] = runErr.Error()
	}
	writeJSON(w, http.StatusOK, payload)
}

// handleQueryCell re-reads one cell without the 1 MiB response cap, so the
// detail panel can show a value the grid only displayed truncated.
func (s *Server) handleQueryCell(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		SQL     string `json:"sql"`
		Row     int    `json:"row"`
		Column  string `json:"column"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	value, isNull, size, err := sess.QueryCell(r.Context(), req.SQL, req.Row, req.Column)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"value": value, "null": isNull, "bytes": size})
}

func (s *Server) handleCancel(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		QueryID string `json:"queryId"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"cancelled": sess.Cancel(req.QueryID)})
}

type rowsRequest struct {
	Session string `json:"session"`
	mysqlx.RowsRequest
}

func (s *Server) handleRows(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req rowsRequest
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	res, err := sess.Rows(r.Context(), req.RowsRequest)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUpdateRow(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		mysqlx.UpdateRowRequest
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	n, err := sess.UpdateRow(r.Context(), req.UpdateRowRequest)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"affected": n})
}

func (s *Server) handleInsertRow(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		mysqlx.InsertRowRequest
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	id, err := sess.InsertRow(r.Context(), req.InsertRowRequest)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"insertId": id})
}

func (s *Server) handleDeleteRow(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		mysqlx.DeleteRowRequest
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	n, err := sess.DeleteRow(r.Context(), req.DeleteRowRequest)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"affected": n})
}

func (s *Server) handleRowSQL(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		mysqlx.RowSQLRequest
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	stmt, err := sess.RowSQL(r.Context(), req.RowSQLRequest)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"sql": stmt})
}

func (s *Server) handleBackupTable(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		mysqlx.BackupRequest
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	res, err := sess.BackupTable(r.Context(), req.BackupRequest)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleProcesslist(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.sessionFromQuery(w, r)
	if !ok {
		return
	}
	list, err := sess.Processlist(r.Context())
	if list == nil {
		list = []mysqlx.Process{}
	}
	// A missing PROCESS privilege is a degraded mode, not a failure: report it
	// so the UI can hide the kill buttons and say why.
	payload := map[string]any{"processes": list, "limited": false}
	if err != nil {
		payload["processes"] = []mysqlx.Process{}
		payload["limited"] = true
		payload["reason"] = "当前账号缺少 PROCESS 权限，无法查看进程列表"
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleKill(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session string `json:"session"`
		ID      int64  `json:"id"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	if err := sess.Kill(r.Context(), req.ID); err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.sessionFromQuery(w, r)
	if !ok {
		return
	}
	status, err := sess.Status(r.Context())
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.store.History())
	case http.MethodDelete:
		if err := s.store.ClearHistory(); err != nil {
			fail(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	default:
		fail(w, http.StatusMethodNotAllowed, errors.New("GET or DELETE required"))
	}
}

// exportSession opens a dedicated connection for a long export so the shared,
// interactive session is not blocked. It falls back to the caller session.
func (s *Server) exportSession(sess *mysqlx.Session, db string) (*mysqlx.Session, func()) {
	ds, err := s.mgr.OpenDedicated(sess.Conn, db)
	if err != nil || ds == nil {
		return sess, func() {}
	}
	return ds, func() { s.mgr.Close(ds.ID) }
}

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req rowsRequest
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	if req.Database == "" || req.Table == "" {
		fail(w, http.StatusBadRequest, errors.New("database and table are required"))
		return
	}
	exists, err := sess.TableExists(r.Context(), req.Database, req.Table)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	if !exists {
		fail(w, http.StatusNotFound, fmt.Errorf("table %s.%s not found", req.Database, req.Table))
		return
	}
	name := safeFileName(req.Database + "." + req.Table + ".csv")
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Cache-Control", "no-store")
	exportSess, done := s.exportSession(sess, req.Database)
	defer done()
	if _, err := exportSess.ExportTable(r.Context(), req.RowsRequest, w); err != nil {
		log.Printf("export %s.%s: %v", req.Database, req.Table, err)
	}
}

func safeFileName(name string) string {
	var b strings.Builder
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	return b.String()
}

func (s *Server) handleSavedQueries(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, s.store.SavedQueries(r.URL.Query().Get("host")))
}

func (s *Server) handleSaveQuery(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var q config.SavedQuery
	if err := decodeJSON(r, &q); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if q.Host == "" {
		fail(w, http.StatusBadRequest, errors.New("host is required"))
		return
	}
	saved, err := s.store.SaveQuery(q)
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteSavedQuery(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		ID string `json:"id"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if err := s.store.DeleteSavedQuery(req.ID); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleBackground(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := filepath.Base(s.store.GetSettings().Background)
	if name == "" || name == "." {
		http.NotFound(w, r)
		return
	}
	p := filepath.Join(s.store.Home(), name)
	f, err := os.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, time.Now(), f)
}

func (s *Server) handleUploadBackground(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	if err := r.ParseMultipartForm(10 << 20); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	file, hdr, err := r.FormFile("file")
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	defer file.Close()
	ext := strings.ToLower(filepath.Ext(hdr.Filename))
	switch ext {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif":
	default:
		fail(w, http.StatusBadRequest, errors.New("only png, jpg, jpeg or webp images are supported"))
		return
	}
	data, err := io.ReadAll(io.LimitReader(file, 8<<20+1))
	if err != nil || len(data) > 8<<20 {
		fail(w, http.StatusBadRequest, errors.New("image is larger than 8 MB"))
		return
	}
	// remove old background files
	for _, old := range []string{"background.png", "background.jpg", "background.jpeg", "background.webp", "background.gif"} {
		_ = os.Remove(filepath.Join(s.store.Home(), old))
	}
	name := "background" + ext
	if err := os.WriteFile(filepath.Join(s.store.Home(), name), data, 0o600); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	settings := s.store.GetSettings()
	settings.Background = name
	if err := s.store.SaveSettings(settings); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"background": name})
}

func (s *Server) handleClearBackground(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	for _, old := range []string{"background.png", "background.jpg", "background.jpeg", "background.webp", "background.gif"} {
		_ = os.Remove(filepath.Join(s.store.Home(), old))
	}
	settings := s.store.GetSettings()
	settings.Background = ""
	if err := s.store.SaveSettings(settings); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleCell(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session  string             `json:"session"`
		Database string             `json:"database"`
		Table    string             `json:"table"`
		Column   string             `json:"column"`
		PK       map[string]*string `json:"pk"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	value, err := sess.Cell(r.Context(), req.Database, req.Table, req.Column, req.PK)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, value)
}

func (s *Server) handleDatabaseExport(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session    string   `json:"session"`
		Database   string   `json:"database"`
		Mode       string   `json:"mode"`
		DataTables []string `json:"dataTables"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	name := safeFileName(req.Database + "-" + req.Mode + ".sql")
	w.Header().Set("Content-Type", "application/sql; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Cache-Control", "no-store")
	exportSess, done := s.exportSession(sess, req.Database)
	defer done()
	if _, err := exportSess.ExportDatabaseSQL(r.Context(), mysqlx.DatabaseExportRequest{
		Database: req.Database, Mode: req.Mode, DataTables: req.DataTables,
	}, w); err != nil {
		log.Printf("database export %s: %v", req.Database, err)
	}
}

func (s *Server) handleDeleteConnections(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if len(req.IDs) == 0 {
		fail(w, http.StatusBadRequest, errors.New("ids are required"))
		return
	}
	if err := s.store.DeleteMany(req.IDs); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": len(req.IDs)})
}

func (s *Server) handleTableColumnsUpdate(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	var req struct {
		Session  string             `json:"session"`
		Database string             `json:"database"`
		Table    string             `json:"table"`
		Columns  []mysqlx.ColumnDef `json:"columns"`
	}
	if err := decodeJSON(r, &req); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	sess, ok := sessionByID(s, w, req.Session)
	if !ok {
		return
	}
	if req.Database == "" || req.Table == "" {
		fail(w, http.StatusBadRequest, errors.New("database and table are required"))
		return
	}
	sqlText, err := sess.AlterTableColumns(r.Context(), req.Database, req.Table, req.Columns)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "sql": sqlText})
}
