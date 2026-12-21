//go:build integration

package calendar

import (
	"context"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
)

// Reads calendars from the running Evolution Data Server (read-only).
// go test -tags integration -run TestAccounts -v ./internal/calendar
func TestAccounts(t *testing.T) {
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Skip("no session bus")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cals, err := ListAccountCalendars(ctx, conn)
	if err != nil {
		t.Fatal(err)
	}
	from, to := Window(time.Now())
	for _, c := range cals {
		evs, writable, err := FetchAccountEvents(ctx, conn, c, from, to, false)
		t.Logf("%-28s account=%q provider=%q writable=%v events=%d err=%v", c.Name, c.Account, c.Provider, writable, len(evs), err)
		if err != nil {
			t.Error(err)
		}
	}
	s := NewStore(t.TempDir())
	if err := s.SyncAccounts(ctx, conn, nil, false); err != nil {
		t.Fatal(err)
	}
	t.Logf("statuses: %+v", s.Statuses())
}
