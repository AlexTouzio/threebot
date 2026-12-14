// Rollback for desktop updates.
//
// Whatever replaces the installed copy — Threebot-Setup-<v>.exe (installer.iss) or a newer portable
// bundle (prepare) — first moves the copy that works into <installDir>\rollback and writes
// rollback\pending:
//
//	from=<version in rollback\app>
//	to=<version being installed>
//	node_sha256=<SHA-256 of rollback\runtime\node.exe>
//	launcher_sha256=<SHA-256 of rollback\Threebot.exe, when there is one>
//
// The next launch puts the new version on trial before anything else: its gateway must answer
// /api/health as `to` within trialTimeout. Then the backup is deleted. If it doesn't, the launcher
// stops it, checks the backup is the one the installer recorded (version and SHA-256), moves it back,
// starts the old gateway and writes %THREEBOT_HOME%\windows-update.json, which the gateway turns into
// the "didn't start, rolled back" notice. Nobody is left with an install that can't start.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	rollbackDirName  = "rollback"
	pendingFileName  = "pending"
	trialLockName    = ".update-trial.lock"
	updateRecordName = "windows-update.json"
	// The same budget `threebot update` gives a new version on macOS and Linux.
	trialTimeout = 90 * time.Second
	// How long the version put back gets to answer before the launcher reports it isn't answering either.
	restoredTimeout = 60 * time.Second
	// A lock older than this belongs to a launcher that died mid-trial.
	staleLockAfter = trialTimeout + restoredTimeout + time.Minute
)

// safeVersion is the version format releases use; anything else in a marker is refused.
var safeVersion = regexp.MustCompile(`^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
var sha256Hex = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
var failedDirName = regexp.MustCompile(`^\.failed-\d+$`)

type updateMarker struct {
	From, To       string
	NodeSHA256     string
	LauncherSHA256 string
}

func parseMarker(data []byte) (updateMarker, error) {
	var m updateMarker
	for _, line := range strings.Split(string(data), "\n") {
		key, value, found := strings.Cut(strings.TrimSpace(line), "=")
		if !found {
			continue
		}
		value = strings.TrimSpace(value)
		switch strings.TrimSpace(key) {
		case "from":
			m.From = value
		case "to":
			m.To = value
		case "node_sha256":
			m.NodeSHA256 = strings.ToLower(value)
		case "launcher_sha256":
			m.LauncherSHA256 = strings.ToLower(value)
		}
	}
	if !safeVersion.MatchString(m.From) || !safeVersion.MatchString(m.To) {
		return m, fmt.Errorf("the rollback marker names no valid versions (from %q, to %q)", m.From, m.To)
	}
	if !sha256Hex.MatchString(m.NodeSHA256) {
		return m, errors.New("the rollback marker has no SHA-256 for the backed-up Node runtime")
	}
	if m.LauncherSHA256 != "" && !sha256Hex.MatchString(m.LauncherSHA256) {
		return m, errors.New("the rollback marker has a malformed SHA-256 for the backed-up launcher")
	}
	return m, nil
}

func (m updateMarker) encode() []byte {
	lines := []string{"from=" + m.From, "to=" + m.To, "node_sha256=" + m.NodeSHA256}
	if m.LauncherSHA256 != "" {
		lines = append(lines, "launcher_sha256="+m.LauncherSHA256)
	}
	return []byte(strings.Join(lines, "\r\n") + "\r\n")
}

func rollbackDir(installDir string) string { return filepath.Join(installDir, rollbackDirName) }

func readMarker(installDir string) (updateMarker, error) {
	data, err := os.ReadFile(filepath.Join(rollbackDir(installDir), pendingFileName))
	if err != nil {
		return updateMarker{}, err
	}
	return parseMarker(data)
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// isRealDir reports a directory that is not a link: cleanup never follows a junction out of installDir.
func isRealDir(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

// verifyBackup checks the backup is complete and is the one recorded when it was taken.
func verifyBackup(installDir string, m updateMarker) error {
	dir := rollbackDir(installDir)
	if !isRealDir(dir) {
		return errors.New("the rollback folder is missing")
	}
	if got := readVersion(filepath.Join(dir, "app")); got != m.From {
		return fmt.Errorf("the backup holds version %q, not %s", got, m.From)
	}
	if !fileExists(filepath.Join(dir, "app", "server", "cli.mjs")) {
		return errors.New("the backed-up app is incomplete")
	}
	sum, err := fileSHA256(filepath.Join(dir, "runtime", "node.exe"))
	if err != nil {
		return fmt.Errorf("the backed-up Node runtime can't be read: %w", err)
	}
	if !strings.EqualFold(sum, m.NodeSHA256) {
		return fmt.Errorf("the backed-up Node runtime changed (SHA-256 %s, expected %s)", sum, m.NodeSHA256)
	}
	if m.LauncherSHA256 != "" {
		sum, err := fileSHA256(filepath.Join(dir, "Threebot.exe"))
		if err != nil {
			return fmt.Errorf("the backed-up launcher can't be read: %w", err)
		}
		if !strings.EqualFold(sum, m.LauncherSHA256) {
			return fmt.Errorf("the backed-up launcher changed (SHA-256 %s, expected %s)", sum, m.LauncherSHA256)
		}
	}
	return nil
}

func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	_ = os.Remove(path)
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// backupForUpdate moves a complete installed copy into rollback\ and records it, before a bundle
// replaces it (installer.iss does the same for Threebot-Setup). A backup still waiting on a trial is
// kept: the version in it is the last one known to start. The returned undo (nil when nothing moved)
// puts the moved copy back if the replacement then fails.
func backupForUpdate(installDir, to string) (undo func(), err error) {
	if !safeVersion.MatchString(to) {
		return nil, fmt.Errorf("refusing to back up for an invalid version %q", to)
	}
	dir := rollbackDir(installDir)
	if m, err := readMarker(installDir); err == nil && verifyBackup(installDir, m) == nil {
		m.To = to
		return nil, writeFileAtomic(filepath.Join(dir, pendingFileName), m.encode())
	}
	app, runtimeDir := filepath.Join(installDir, "app"), filepath.Join(installDir, "runtime")
	from := readVersion(app)
	if !safeVersion.MatchString(from) || !fileExists(filepath.Join(app, "server", "cli.mjs")) || !fileExists(filepath.Join(runtimeDir, "node.exe")) {
		return nil, nil // a fresh or incomplete install: nothing that worked to go back to
	}
	if isRealDir(dir) {
		if err := os.RemoveAll(dir); err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	undo = func() {
		for _, name := range []string{"app", "runtime"} {
			if _, err := os.Lstat(filepath.Join(dir, name)); err == nil {
				if isRealDir(filepath.Join(installDir, name)) {
					_ = os.RemoveAll(filepath.Join(installDir, name)) // a partial replacement
				}
				_ = os.Rename(filepath.Join(dir, name), filepath.Join(installDir, name))
			}
		}
		_ = os.RemoveAll(dir)
	}
	if err := os.Rename(app, filepath.Join(dir, "app")); err != nil {
		undo()
		return nil, err
	}
	if err := os.Rename(runtimeDir, filepath.Join(dir, "runtime")); err != nil {
		undo()
		return nil, err
	}
	m := updateMarker{From: from, To: to}
	if m.NodeSHA256, err = fileSHA256(filepath.Join(dir, "runtime", "node.exe")); err != nil {
		undo()
		return nil, err
	}
	if exe := filepath.Join(installDir, "Threebot.exe"); fileExists(exe) {
		if err := copyFile(exe, filepath.Join(dir, "Threebot.exe")); err == nil {
			m.LauncherSHA256, _ = fileSHA256(filepath.Join(dir, "Threebot.exe"))
		}
	}
	if err := writeFileAtomic(filepath.Join(dir, pendingFileName), m.encode()); err != nil {
		undo()
		return nil, err
	}
	return undo, nil
}

// restoreBackup swaps rollback\{app,runtime,Threebot.exe} back in. The copy that failed moves into a
// .failed-<n> folder first (Windows lets a running exe be renamed, not deleted), and every move is
// undone if a later one fails, so a failed restore leaves the new version as it was.
func restoreBackup(installDir string, m updateMarker) error {
	if err := verifyBackup(installDir, m); err != nil {
		return err
	}
	dir := rollbackDir(installDir)
	failed := filepath.Join(installDir, fmt.Sprintf(".failed-%d", time.Now().UnixNano()))
	if err := os.MkdirAll(failed, 0o755); err != nil {
		return err
	}
	type move struct{ from, to string }
	var done []move
	undo := func() {
		for i := len(done) - 1; i >= 0; i-- {
			_ = os.Rename(done[i].to, done[i].from)
		}
	}
	rename := func(from, to string) error {
		if err := os.Rename(from, to); err != nil {
			return err
		}
		done = append(done, move{from, to})
		return nil
	}
	names := []string{"app", "runtime"}
	if m.LauncherSHA256 != "" {
		names = append(names, "Threebot.exe")
	}
	for _, name := range names {
		current, backup := filepath.Join(installDir, name), filepath.Join(dir, name)
		if _, err := os.Lstat(current); err == nil {
			if err := rename(current, filepath.Join(failed, name)); err != nil {
				undo()
				return fmt.Errorf("couldn't move the failed %s aside: %w", name, err)
			}
		}
		if err := rename(backup, current); err != nil {
			undo()
			return fmt.Errorf("couldn't put the previous %s back: %w", name, err)
		}
	}
	_ = os.RemoveAll(dir)
	_ = os.RemoveAll(failed) // best effort: a running Threebot.exe stays until cleanupLeftovers
	return nil
}

// cleanupLeftovers removes what earlier restores couldn't delete yet, and a rollback folder no
// marker describes (an interrupted commit or backup), so old copies never pile up.
func cleanupLeftovers(installDir string) {
	entries, err := os.ReadDir(installDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if failedDirName.MatchString(entry.Name()) && isRealDir(filepath.Join(installDir, entry.Name())) {
			_ = os.RemoveAll(filepath.Join(installDir, entry.Name()))
		}
	}
	dir := rollbackDir(installDir)
	if _, err := os.Stat(filepath.Join(dir, pendingFileName)); os.IsNotExist(err) && isRealDir(dir) {
		_ = os.RemoveAll(dir)
	}
}

// acquireTrialLock keeps two launches (the installer's --background run and a click on the shortcut)
// from trying or restoring at the same time. The returned func releases it.
func acquireTrialLock(installDir string, now time.Time) (func(), bool) {
	lock := filepath.Join(installDir, trialLockName)
	for attempt := 0; attempt < 2; attempt++ {
		f, err := os.OpenFile(lock, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			fmt.Fprintf(f, "%d\n", os.Getpid())
			f.Close()
			return func() { _ = os.Remove(lock) }, true
		}
		info, statErr := os.Stat(lock)
		if statErr != nil || now.Sub(info.ModTime()) < staleLockAfter {
			return func() {}, false
		}
		_ = os.Remove(lock) // left by a launcher that died mid-trial
	}
	return func() {}, false
}

// updateRecord is what the gateway reads from windows-update.json (see server/release.mts).
type updateRecord struct {
	Kind    string `json:"kind"` // "updated" or "rolledBack"
	From    string `json:"from"`
	To      string `json:"to"`
	At      string `json:"at"`
	Healthy bool   `json:"healthy"`
	Reason  string `json:"reason,omitempty"`
}

func writeUpdateRecord(home string, record updateRecord) error {
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(home, 0o755); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(home, updateRecordName), append(data, '\n'))
}

// updateLog appends to %THREEBOT_HOME%\logs\update.log in the gateway's format, so the whole story of
// an update — download, checksum, installer, trial, rollback — reads in one place.
func updateLog(home string, now func() time.Time) func(string) {
	return func(line string) {
		dir := filepath.Join(home, "logs")
		if os.MkdirAll(dir, 0o755) != nil {
			return
		}
		f, err := os.OpenFile(filepath.Join(dir, "update.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			return
		}
		defer f.Close()
		fmt.Fprintf(f, "%s %s\n", now().UTC().Format("2006-01-02T15:04:05.000Z"), line)
	}
}

// gatewayOps is how a trial starts, stops and asks the gateway; tests stand in for it.
type gatewayOps struct {
	start func(appDir, nodeExe string) error
	stop  func()
	// waitFor reports whether the gateway answers /api/health as version within timeout.
	waitFor func(version string, timeout time.Duration) bool
	log     func(string)
	now     func() time.Time
}

type trialOutcome int

const (
	noTrial     trialOutcome = iota // nothing was waiting for a trial
	trialPassed                     // the new version answered; its backup is gone
	trialRolled                     // the new version didn't answer; the previous one is back
	trialStuck                      // the new version didn't answer and the backup couldn't be restored
	trialBusy                       // another launch is running the trial
)

// settleUpdate runs before the gateway is started normally. With outcome noTrial or trialBusy the
// caller goes on as usual; with any other, the trial already started a gateway.
func settleUpdate(installDir, home string, ops gatewayOps) trialOutcome {
	if _, err := os.Stat(filepath.Join(rollbackDir(installDir), pendingFileName)); err != nil {
		cleanupLeftovers(installDir)
		return noTrial
	}
	release, ok := acquireTrialLock(installDir, ops.now())
	if !ok {
		return trialBusy
	}
	defer release()
	defer cleanupLeftovers(installDir)

	m, err := readMarker(installDir)
	if err != nil {
		ops.log("Windows update: ignoring an unreadable rollback marker: " + err.Error())
		_ = os.RemoveAll(rollbackDir(installDir))
		return noTrial
	}
	appDir := filepath.Join(installDir, "app")
	nodeExe := filepath.Join(installDir, "runtime", "node.exe")
	installed := readVersion(appDir)
	complete := installed != "" && fileExists(filepath.Join(appDir, "server", "cli.mjs")) && fileExists(nodeExe)

	if complete && installed != m.To {
		// The update never landed (the installer put the old copy back itself): nothing to try.
		ops.log(fmt.Sprintf("Windows update: %s wasn't installed (found %s); discarding its rollback copy", m.To, installed))
		_ = os.RemoveAll(rollbackDir(installDir))
		return noTrial
	}

	reason := ""
	if complete {
		ops.log(fmt.Sprintf("Windows update: trying %s (was %s); it has %s to answer", m.To, m.From, trialTimeout))
		ops.stop() // whatever answers on the port now is not the version on trial
		if err := ops.start(appDir, nodeExe); err != nil {
			reason = "it couldn't start: " + err.Error()
		} else if ops.waitFor(m.To, trialTimeout) {
			_ = os.RemoveAll(rollbackDir(installDir))
			ops.log(fmt.Sprintf("Windows update: %s is running; removed the rollback copy of %s", m.To, m.From))
			return trialPassed
		} else {
			reason = fmt.Sprintf("it stopped or didn't answer as %s within %s", m.To, trialTimeout)
		}
	} else {
		reason = "the installed copy is incomplete"
	}

	ops.log(fmt.Sprintf("Windows update: %s failed (%s); rolling back to %s", m.To, reason, m.From))
	ops.stop()
	if err := restoreBackup(installDir, m); err != nil {
		ops.log("Windows update: couldn't roll back: " + err.Error())
		_ = writeUpdateRecord(home, updateRecord{Kind: "failed", From: m.From, To: m.To, At: ops.now().UTC().Format(time.RFC3339), Reason: reason + "; rollback failed: " + err.Error()})
		if complete {
			// Leave the new version running if it ever comes up; its backup stays for another try.
			_ = ops.start(appDir, nodeExe)
		}
		return trialStuck
	}
	// Written before the old gateway starts, so its start-up reads it and shows the notice.
	record := updateRecord{Kind: "rolledBack", From: m.From, To: m.To, At: ops.now().UTC().Format(time.RFC3339), Reason: reason}
	_ = writeUpdateRecord(home, record)
	record.Healthy = ops.start(appDir, nodeExe) == nil && ops.waitFor(m.From, restoredTimeout)
	if record.Healthy {
		ops.log(fmt.Sprintf("Windows update: rolled back to %s, which is running", m.From))
	} else {
		ops.log(fmt.Sprintf("Windows update: rolled back to %s, which isn't answering either", m.From))
	}
	_ = writeUpdateRecord(home, record)
	return trialRolled
}
