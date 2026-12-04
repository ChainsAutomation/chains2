package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"

	chains "chains-automation"
	"chains-automation/operator"
	"chains-automation/state"
)

type placementEdit struct {
	ctx             context.Context
	service, device string
	location, tags  json.RawMessage
	spatial         json.RawMessage
	attrs           json.RawMessage
	done            chan error
}

func (e *Engine) editPlacement(ctx context.Context, edit placementEdit) error {
	update, err := e.authority.EditPlacement(edit.service, edit.device, func(p state.PlacementOverride) (state.PlacementOverride, error) {
		for _, field := range []struct {
			raw json.RawMessage
			dst **[]string
		}{{edit.location, &p.Location}, {edit.tags, &p.Tags}} {
			if len(field.raw) == 0 {
				continue
			}
			if bytes.Equal(bytes.TrimSpace(field.raw), []byte("null")) {
				*field.dst = nil
				continue
			}
			var list []string
			if err := json.Unmarshal(field.raw, &list); err != nil {
				return p, errors.New("location and tags must be string arrays or null")
			}
			*field.dst = &list
		}
		if len(edit.spatial) > 0 {
			if bytes.Equal(bytes.TrimSpace(edit.spatial), []byte("null")) {
				p.Spatial = nil
				p.ClearSpatial = true
			} else {
				var sp chains.SpatialPlacement
				dec := json.NewDecoder(bytes.NewReader(edit.spatial))
				dec.DisallowUnknownFields()
				if err := dec.Decode(&sp); err != nil || dec.Decode(new(any)) != io.EOF {
					return p, errors.New("spatial must be a spatial placement object or null")
				}
				if err := sp.Normalize(); err != nil {
					return p, err
				}
				p.Spatial = &sp
				p.ClearSpatial = false
			}
		}
		if len(edit.attrs) > 0 {
			if bytes.Equal(bytes.TrimSpace(edit.attrs), []byte("null")) {
				p.Attrs = nil
			} else {
				var raw map[string]string
				if err := json.Unmarshal(edit.attrs, &raw); err != nil {
					return p, errors.New("attrs must be a string map or null")
				}
				norm, err := chains.NormalizeAttrs(raw)
				if err != nil {
					return p, err
				}
				if norm == nil {
					empty := map[string]string{}
					p.Attrs = &empty
				} else {
					p.Attrs = &norm
				}
			}
		}
		validation := chains.Placement{}
		if p.Location != nil {
			validation.Location = *p.Location
		}
		if p.Tags != nil {
			validation.Tags = *p.Tags
		}
		if err := validation.Normalize(); err != nil {
			return p, err
		}
		if p.Tags != nil {
			p.Tags = &validation.Tags
		}
		return p, nil
	})
	if err != nil {
		return err
	}
	if update.Revision == 0 {
		return errors.New("placement commit failed")
	}
	cause, _ := chains.New("operator.placement", e.node.Source, nil)
	if err := e.publishUpdate(ctx, cause, update); err != nil {
		e.log.Warn("publish placement revision", "error", err)
	}
	e.offerTrace(operator.Record{Type: "device.placement.changed", Service: edit.service, Device: edit.device, Summary: "Device placement updated"})
	return nil
}

func (e *Engine) deviceRoutes(mux *http.ServeMux, auth func(http.HandlerFunc) http.HandlerFunc) {
	base := operator.Base + "/devices"
	mux.HandleFunc("GET "+base, auth(e.listDevices))
	mux.HandleFunc("PATCH "+base+"/{service}/{device}/placement", auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Location json.RawMessage `json:"location"`
			Tags     json.RawMessage `json:"tags"`
			Spatial  json.RawMessage `json:"spatial"`
			Attrs    json.RawMessage `json:"attrs"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&body) != nil || decoder.Decode(new(any)) != io.EOF || (len(body.Location) == 0 && len(body.Tags) == 0 && len(body.Spatial) == 0 && len(body.Attrs) == 0) {
			http.Error(w, "provide location, tags, spatial, or attrs", 400)
			return
		}
		edit := placementEdit{r.Context(), r.PathValue("service"), r.PathValue("device"), body.Location, body.Tags, body.Spatial, body.Attrs, make(chan error, 1)}
		select {
		case e.placementEdits <- edit:
		case <-r.Context().Done():
			return
		}
		select {
		case <-r.Context().Done():
			return
		case err := <-edit.done:
			if err != nil {
				status := http.StatusBadRequest
				if errors.Is(err, state.ErrUnknownDevice) {
					status = http.StatusNotFound
				}
				http.Error(w, err.Error(), status)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		}
	}))
}

type deviceEntry struct {
	ServiceID   string                     `json:"service_id"`
	ServiceName string                     `json:"service_name"`
	ServiceType string                     `json:"service_type"`
	Device      chains.Device              `json:"device"`
	State       map[string]state.Attribute `json:"state"`
}

func (e *Engine) listDevices(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	input := map[string]any{}
	if q.Has("location") {
		input["location"] = q.Get("location")
	}
	if segments := q["location_segment"]; len(segments) > 0 {
		if q.Has("location") {
			http.Error(w, "choose one location syntax", 400)
			return
		}
		input["location"] = segments
	}
	if tags := q["tag"]; len(tags) > 0 {
		input["tags"] = tags
	}
	if attrs := q["attr"]; len(attrs) > 0 {
		parsed := map[string]string{}
		for _, pair := range attrs {
			k, v, ok := strings.Cut(pair, "=")
			if !ok {
				k, v, ok = strings.Cut(pair, ":")
			}
			if !ok || strings.TrimSpace(k) == "" || strings.TrimSpace(v) == "" {
				http.Error(w, "attr must be key=value", 400)
				return
			}
			parsed[k] = v
		}
		input["attrs"] = parsed
	}
	filter, err := chains.ParsePlacementFilter(input)
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	var revision uint64
	entries := []deviceEntry{}
	class := q.Get("device_class")
	unassigned := q.Get("unassigned") == "true"
	e.view.Read(func(s state.Snapshot) {
		revision = s.Revision
		for _, service := range s.Services {
			for _, d := range service.Devices {
				if unassigned && len(d.Location) > 0 || class != "" && !slices.Contains(d.Classes, class) || !filter.Match(d.Placement) || !filter.MatchAttrs(d.Attrs) {
					continue
				}
				values := map[string]state.Attribute{}
				for name, v := range s.Devices[state.Address(service.UUID, d.ID)] {
					if hasAttribute(d, name) {
						values[name] = v
					}
				}
				entries = append(entries, deviceEntry{service.UUID, service.Name, service.ServiceType, d, values})
			}
		}
	})
	slices.SortFunc(entries, compareDeviceEntries)
	writeJSON(w, 200, struct {
		Revision uint64        `json:"revision"`
		Devices  []deviceEntry `json:"devices"`
	}{revision, entries})
}

func compareDeviceEntries(a, b deviceEntry) int {
	if n := slices.Compare(a.Device.Location, b.Device.Location); n != 0 {
		return n
	}
	if n := strings.Compare(a.Device.Name, b.Device.Name); n != 0 {
		return n
	}
	if n := strings.Compare(a.ServiceID, b.ServiceID); n != 0 {
		return n
	}
	return strings.Compare(a.Device.ID, b.Device.ID)
}
