package pet

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"home-os/api/internal/middleware"
	"home-os/api/internal/search"
	"home-os/api/internal/searchqueue"
	"home-os/api/pkg/apierr"
)

type searchIndexer interface {
	IndexDocument(ctx context.Context, doc search.SearchDocument) error
	DeleteDocument(ctx context.Context, id string) error
}

// Handler holds dependencies for pet HTTP handlers.
type Handler struct {
	repo   *Repo
	search searchIndexer
}

// NewHandler creates a new pet handler.
func NewHandler(repo *Repo) *Handler {
	return &Handler{repo: repo}
}

func (h *Handler) WithSearchClient(sc *search.Client) *Handler {
	h.search = sc
	return h
}

func (h *Handler) indexPet(ctx context.Context, p *Pet) {
	// Delegates to the one document builder (#5314). searchqueue.Document
	// reads the row and produces the same document the index queue's drain
	// writes, so a write made here and the same write made through an MCP tool
	// cannot index differently — and there is no second copy of the document
	// rules to drift. A failure is only logged: the trigger already queued the
	// row, so the drain retries it.
	if h.search == nil {
		return
	}
	if err := searchqueue.IndexNow(ctx, h.repo.pool, h.search, "pet", p.ID.String()); err != nil {
		slog.Warn("pet: indexed later by the queue", "id", p.ID, "error", err)
	}
}

func (h *Handler) deletePetIndex(ctx context.Context, id string) {
	if h.search == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			slog.Warn("pet: panic during search deletion", "panic", r)
		}
	}()
	if err := h.search.DeleteDocument(context.Background(), "pet-"+id); err != nil {
		slog.Warn("pet: failed to delete from search", "id", id, "error", err)
	}
}

// --- request / response types ---

// dateLayout is the wire format of DATE columns, the same one people, bill and
// asset use. pets.date_of_birth is a DATE, not a moment: a *time.Time here
// would decode only RFC3339 ("2020-05-12T00:00:00Z") and reject the
// "2020-05-12" the UI's date input sends, so every save of a pet with a
// birthday was a 400 (found in #6028).
const dateLayout = "2006-01-02"

// parseDate reads an optional YYYY-MM-DD ("" or null means no date). RFC3339
// is still accepted so a client that sent the old full-timestamp shape keeps
// working; only the date part is kept. Surrounding space is trimmed, as every
// other text field in the API does.
func parseDate(s *string) (*time.Time, error) {
	if s == nil {
		return nil, nil
	}
	v := strings.TrimSpace(*s)
	if v == "" {
		return nil, nil
	}
	if t, err := time.Parse(dateLayout, v); err == nil {
		return &t, nil
	}
	t, err := time.Parse(time.RFC3339, v)
	if err != nil {
		return nil, err
	}
	y, m, d := t.Date()
	day := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	return &day, nil
}

// petRequest is the body of POST and PUT /api/v1/pets. PUT is a full replace.
//
// The vet is a family vendor: send vet_vendor_id (a vendor of another family
// is a 404). vet_name / vet_phone are accepted for older clients (the UI
// still sends them) and are never stored on the pet: when vet_vendor_id is
// absent they are matched to a family vendor (same name with a compatible
// phone, or the same phone when there is no name, as migration 043 did) or a
// new vendor with trades ["vet"] is created. vet_vendor_id wins when both
// are sent. Sending neither clears the vet.
type petRequest struct {
	Name        string     `json:"name"`
	Species     *string    `json:"species"`
	Breed       *string    `json:"breed"`
	DateOfBirth *string    `json:"date_of_birth"`
	VetVendorID *uuid.UUID `json:"vet_vendor_id"`
	VetName     *string    `json:"vet_name"`
	VetPhone    *string    `json:"vet_phone"`
	Notes       *string    `json:"notes"`
}

func (req petRequest) pet() (*Pet, VetRef, error) {
	dob, err := parseDate(req.DateOfBirth)
	if err != nil {
		return nil, VetRef{}, err
	}
	return &Pet{
		Name:        req.Name,
		Species:     req.Species,
		Breed:       req.Breed,
		DateOfBirth: dob,
		VetVendorID: req.VetVendorID,
		Notes:       req.Notes,
	}, VetRef{Name: req.VetName, Phone: req.VetPhone}, nil
}

// petResponse: vet_name and vet_phone are the vet vendor's name and phone.
type petResponse struct {
	ID          string     `json:"id"`
	HouseholdID string     `json:"household_id"`
	Name        string     `json:"name"`
	Species     *string    `json:"species,omitempty"`
	Breed       *string    `json:"breed,omitempty"`
	DateOfBirth *string    `json:"date_of_birth,omitempty"`
	VetVendorID *string    `json:"vet_vendor_id,omitempty"`
	VetName     *string    `json:"vet_name,omitempty"`
	VetPhone    *string    `json:"vet_phone,omitempty"`
	Notes       *string    `json:"notes,omitempty"`
	CreatedAt   string     `json:"created_at"`
	UpdatedAt   string     `json:"updated_at"`
}

// dateString formats a DATE column as YYYY-MM-DD, nil when unset.
func dateString(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := t.Format(dateLayout)
	return &s
}

func toPetResponse(p *Pet) petResponse {
	var vetID *string
	if p.VetVendorID != nil {
		s := p.VetVendorID.String()
		vetID = &s
	}
	return petResponse{
		ID:          p.ID.String(),
		HouseholdID: p.HouseholdID.String(),
		Name:        p.Name,
		Species:     p.Species,
		Breed:       p.Breed,
		DateOfBirth: dateString(p.DateOfBirth),
		VetVendorID: vetID,
		VetName:     p.VetName,
		VetPhone:    p.VetPhone,
		Notes:       p.Notes,
		CreatedAt:   p.CreatedAt.Format(time.RFC3339),
		UpdatedAt:   p.UpdatedAt.Format(time.RFC3339),
	}
}

func toPetResponses(pets []*Pet) []petResponse {
	out := make([]petResponse, 0, len(pets))
	for _, p := range pets {
		out = append(out, toPetResponse(p))
	}
	return out
}

// householdID extracts the household UUID from the JWT claims in the request context.
func householdID(r *http.Request) (uuid.UUID, error) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		return uuid.Nil, apierr.ErrForbidden
	}
	return uuid.Parse(claims.HouseholdID)
}

// List returns all pets for the authenticated household.
// GET /api/v1/pets
func (h *Handler) List(w http.ResponseWriter, r *http.Request) {
	hid, err := householdID(r)
	if err != nil {
		apierr.Forbidden(w, "missing household context")
		return
	}

	pets, err := h.repo.List(r.Context(), hid)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	apierr.JSON(w, http.StatusOK, map[string]any{
		"data": toPetResponses(pets),
	})
}

// Get returns a single pet by ID.
// GET /api/v1/pets/:id
func (h *Handler) Get(w http.ResponseWriter, r *http.Request) {
	hid, err := householdID(r)
	if err != nil {
		apierr.Forbidden(w, "missing household context")
		return
	}

	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid pet id")
		return
	}

	pet, err := h.repo.Get(r.Context(), hid, id)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if pet == nil {
		apierr.NotFound(w, "pet not found")
		return
	}

	apierr.JSON(w, http.StatusOK, map[string]any{
		"data": toPetResponse(pet),
	})
}

// Create inserts a new pet for the authenticated household.
// POST /api/v1/pets
func (h *Handler) Create(w http.ResponseWriter, r *http.Request) {
	hid, err := householdID(r)
	if err != nil {
		apierr.Forbidden(w, "missing household context")
		return
	}

	var req petRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid request body")
		return
	}

	if req.Name == "" {
		apierr.BadRequest(w, "name is required")
		return
	}

	p, vet, err := req.pet()
	if err != nil {
		apierr.BadRequest(w, "date_of_birth must be a date (YYYY-MM-DD)")
		return
	}

	created, err := h.repo.Create(r.Context(), hid, p, vet)
	if err != nil {
		apierr.DB(w, err)
		return
	}

	h.indexPet(r.Context(), created)

	apierr.JSON(w, http.StatusCreated, map[string]any{
		"data": toPetResponse(created),
	})
}

// Update modifies an existing pet.
// PUT /api/v1/pets/:id
func (h *Handler) Update(w http.ResponseWriter, r *http.Request) {
	hid, err := householdID(r)
	if err != nil {
		apierr.Forbidden(w, "missing household context")
		return
	}

	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid pet id")
		return
	}

	var req petRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid request body")
		return
	}

	if req.Name == "" {
		apierr.BadRequest(w, "name is required")
		return
	}

	p, vet, err := req.pet()
	if err != nil {
		apierr.BadRequest(w, "date_of_birth must be a date (YYYY-MM-DD)")
		return
	}

	updated, err := h.repo.Update(r.Context(), hid, id, p, vet)
	if err != nil {
		apierr.DB(w, err)
		return
	}
	if updated == nil {
		apierr.NotFound(w, "pet not found")
		return
	}

	h.indexPet(r.Context(), updated)

	apierr.JSON(w, http.StatusOK, map[string]any{
		"data": toPetResponse(updated),
	})
}

// Delete removes a pet.
// DELETE /api/v1/pets/:id
func (h *Handler) Delete(w http.ResponseWriter, r *http.Request) {
	hid, err := householdID(r)
	if err != nil {
		apierr.Forbidden(w, "missing household context")
		return
	}

	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid pet id")
		return
	}

	if err := h.repo.Delete(r.Context(), hid, id); err != nil {
		apierr.NotFound(w, "pet not found")
		return
	}

	h.deletePetIndex(r.Context(), id.String())

	w.WriteHeader(http.StatusNoContent)
}
