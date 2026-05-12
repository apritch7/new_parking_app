let timeOffsetMs = 0;

const views = [
  "opening-view",
  "onboarding-view",
  "allow-location-1-view",
  "allow-location-2-view",
  "location-required-view",
  "swipe-begin-view",
  "start-parking-view",
  "parking-timer-view",
  "call-help-view",
  "loading-view",
  "walking-view",
  "made-safe-view",
  "cancel-confirm-view"
];

let activeViewId = "opening-view";
let onboardingSlideIndex = 0;
let helpTapCount = 0;
let helpTapResetTimer = null;
let parkingStartMs = null;
let parkingTimerInterval = null;
let swipeTransitionInProgress = false;
let locationPermissionDeferred = false;
let cancelCountdownTimer = null;
let cancelCountdownValue = 3;
let cancelReturnViewId = "walking-view";
let mapKitReady = false;
let activeMapProvider = "none";
let geoWatchId = null;
let volunteerMoveTimer = null;
let walkingRouteOverlay = null;
const userLocationLayers = new Map();
const parkedCarLayers = new Map();
const volunteerLayers = new Map();
const routeLayers = new Map();
let parkedCarSet = false;
let routeDemoEnabled = false;
let osrmRouteDebounceTimer = null;
let lastOsrmRouteKey = "";
let osrmRouteRequestId = 0;

/** Call for Help: move only the user marker along the route polyline (no volunteer on this map). */
let callHelpRouteFollow = {
  active: false,
  latlngs: [],
  t: 0,
  rafId: null,
  startedAt: 0,
  durationMs: 52000
};

const defaultCenterCoord = { latitude: 35.9546, longitude: -83.9292 };
/** Fixed “parked car” location: 2200 Cumberland Ave, Knoxville, TN 37916 */
const PARKED_CAR_FIXED_COORD = { latitude: 35.95387, longitude: -83.939193 };
let parkedCarCoord = { ...PARKED_CAR_FIXED_COORD };
let latestUserCoord = { latitude: 35.9541, longitude: -83.9285 };
let volunteerCoord = { latitude: 35.9541, longitude: -83.9285 };

/** Start parking map shows "you" at Cumberland until Start parking is tapped; later screens use real GPS. */
let emulateUserAtCumberlandOnStartMap = true;

function getEffectiveUserCoordForMap(slotId) {
  if (slotId === "map-start" && emulateUserAtCumberlandOnStartMap) {
    return { latitude: PARKED_CAR_FIXED_COORD.latitude, longitude: PARKED_CAR_FIXED_COORD.longitude };
  }
  if (slotId === "map-help" && callHelpRouteFollow.active && callHelpRouteFollow.latlngs.length >= 2) {
    return interpolateAlongRouteLatLngs(callHelpRouteFollow.latlngs, callHelpRouteFollow.t);
  }
  return latestUserCoord;
}

function flattenLeafletRouteLatLngs(raw) {
  if (!raw || !raw.length) return [];
  let a = raw;
  while (Array.isArray(a[0]) && a[0].length !== undefined && typeof a[0].lat !== "number") {
    if (typeof a[0][0] === "number") break;
    a = a[0];
  }
  return a.map((p) => {
    if (p && typeof p.lat === "number") return { lat: p.lat, lng: p.lng };
    if (Array.isArray(p)) return { lat: p[0], lng: p[1] };
    return null;
  }).filter(Boolean);
}

function interpolateAlongRouteLatLngs(pts, t) {
  const clamped = Math.max(0, Math.min(1, t));
  if (!pts || pts.length === 0) return latestUserCoord;
  if (pts.length === 1) return { latitude: pts[0].lat, longitude: pts[0].lng };
  const segLens = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].lat - pts[i - 1].lat, pts[i].lng - pts[i - 1].lng);
    segLens.push(d);
    total += d;
  }
  if (total < 1e-14) return { latitude: pts[0].lat, longitude: pts[0].lng };
  const dist = clamped * total;
  let acc = 0;
  for (let i = 0; i < segLens.length; i++) {
    if (acc + segLens[i] >= dist) {
      const u = segLens[i] < 1e-14 ? 0 : (dist - acc) / segLens[i];
      const a = pts[i];
      const b = pts[i + 1];
      return {
        latitude: a.lat + (b.lat - a.lat) * u,
        longitude: a.lng + (b.lng - a.lng) * u
      };
    }
    acc += segLens[i];
  }
  const end = pts[pts.length - 1];
  return { latitude: end.lat, longitude: end.lng };
}

function stopCallHelpRouteFollow() {
  if (callHelpRouteFollow.rafId != null) {
    cancelAnimationFrame(callHelpRouteFollow.rafId);
    callHelpRouteFollow.rafId = null;
  }
  callHelpRouteFollow.active = false;
  callHelpRouteFollow.latlngs = [];
  callHelpRouteFollow.t = 0;
}

function restartCallHelpRouteFollowAnimation() {
  if (activeMapProvider !== "leaflet" || !window.L) return;
  if (activeViewId !== "call-help-view" || !routeDemoEnabled || !parkedCarSet) {
    stopCallHelpRouteFollow();
    return;
  }
  const layer = routeLayers.get("map-help");
  if (!layer || typeof layer.getLatLngs !== "function") return;
  const flat = flattenLeafletRouteLatLngs(layer.getLatLngs());
  if (flat.length < 2) return;
  stopCallHelpRouteFollow();
  callHelpRouteFollow.latlngs = flat;
  callHelpRouteFollow.active = true;
  callHelpRouteFollow.t = 0;
  callHelpRouteFollow.startedAt = performance.now();
  callHelpRouteFollow.durationMs = Math.min(88000, Math.max(20000, flat.length * 95));

  const tick = () => {
    if (!callHelpRouteFollow.active || activeViewId !== "call-help-view" || !routeDemoEnabled) {
      stopCallHelpRouteFollow();
      updateProviderUserMarkers();
      return;
    }
    const elapsed = performance.now() - callHelpRouteFollow.startedAt;
    callHelpRouteFollow.t = Math.min(1, elapsed / callHelpRouteFollow.durationMs);
    updateProviderUserMarkers();
    const mapHelp = mapInstances.get("map-help");
    if (mapHelp) {
      const pos = interpolateAlongRouteLatLngs(callHelpRouteFollow.latlngs, callHelpRouteFollow.t);
      const z = leafletZoomForSlot("map-help");
      mapHelp.setView([pos.latitude, pos.longitude], z, { animate: false });
    }
    if (callHelpRouteFollow.t < 1) {
      callHelpRouteFollow.rafId = requestAnimationFrame(tick);
    } else {
      callHelpRouteFollow.rafId = null;
    }
  };
  callHelpRouteFollow.rafId = requestAnimationFrame(tick);
}

/** Volunteer starts a short walk from the user (not from the parked car) so the approach feels natural. */
function placeVolunteerStartNearUser() {
  const u = latestUserCoord;
  const cosLat = Math.max(0.25, Math.cos((u.latitude * Math.PI) / 180));
  const minR = 0.00055;
  const maxR = 0.00135;
  const r = minR + Math.random() * (maxR - minR);
  const angle = Math.random() * Math.PI * 2;
  volunteerCoord = {
    latitude: u.latitude + Math.cos(angle) * r,
    longitude: u.longitude + (Math.sin(angle) * r) / cosLat
  };
}
const mapInstances = new Map();
const volunteerImageSrc = "https://www.figma.com/api/mcp/asset/e1812f10-b92e-4646-b932-e6e8f6d3b2ee";

const PARKING_NOTE_STORAGE_KEY = "parkpal_parking_note";

function getStoredParkingNote() {
  try {
    return localStorage.getItem(PARKING_NOTE_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function setStoredParkingNote(text) {
  try {
    localStorage.setItem(PARKING_NOTE_STORAGE_KEY, text);
  } catch {
    /* ignore quota / private mode */
  }
}

function clearParkingSessionNote() {
  try {
    localStorage.removeItem(PARKING_NOTE_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  const noteInput = document.getElementById("parking-note-input");
  if (noteInput) noteInput.value = "";
  const noteCount = document.getElementById("parking-note-count");
  if (noteCount) noteCount.textContent = "0/200";
  syncHelpNotePreview();
}

const mapSlots = [
  { id: "map-start", zoomDelta: 0.02 },
  { id: "map-timer", zoomDelta: 0.012 },
  /* Wider default region on Call for Help (matches calmer map framing in design). */
  { id: "map-help", zoomDelta: 0.036 },
  /* Walking map: wider framing like Figma (neighborhood context, not highway zoom). */
  { id: "map-walking", zoomDelta: 0.036 }
];

function leafletZoomForSlot(slotId) {
  if (slotId === "map-help") return 14;
  if (slotId === "map-walking") return 13;
  const slot = mapSlots.find((s) => s.id === slotId);
  const zd = slot?.zoomDelta ?? 0.012;
  return zd <= 0.012 ? 16 : 15;
}

const viewEls = new Map();
const onboardingTrack = document.getElementById("onboarding-track");
const onboardingSlides = Array.from(document.querySelectorAll(".onboarding-slide"));

function syncHelpNotePreview() {
  const previewWrap = document.getElementById("help-note-preview");
  const previewText = document.getElementById("help-note-preview-text");
  if (!previewWrap || !previewText) return;
  const noteInput = document.getElementById("parking-note-input");
  const raw = noteInput ? noteInput.value : getStoredParkingNote();
  const note = (raw || "").trim();
  if (!note) {
    previewText.textContent = "";
    previewWrap.classList.add("help-note-preview--hidden");
    previewWrap.classList.remove("help-note-preview--empty");
    return;
  }
  previewText.textContent = note;
  previewWrap.classList.remove("help-note-preview--hidden", "help-note-preview--empty");
}

function formatTime(date) {
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function updateStatusTime() {
  const timeEl = document.getElementById("status-time");
  if (!timeEl) return;
  const now = new Date(Date.now() + timeOffsetMs);
  timeEl.textContent = formatTime(now);
}

async function syncTimeFromApi() {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    const response = await fetch(`https://worldtimeapi.org/api/timezone/${encodeURIComponent(timezone)}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Time API request failed");
    const data = await response.json();
    const apiDate = new Date(data.datetime);
    if (Number.isNaN(apiDate.getTime())) throw new Error("Invalid API time");
    timeOffsetMs = apiDate.getTime() - Date.now();
    updateStatusTime();
  } catch {
    timeOffsetMs = 0;
    updateStatusTime();
  }
}

function setActiveView(id) {
  if (!views.includes(id)) return;
  if (id !== "cancel-confirm-view") stopCancelCountdown();
  const previousViewId = activeViewId;
  activeViewId = id;
  if (previousViewId === "call-help-view" && id !== "call-help-view") {
    stopCallHelpRouteFollow();
  }
  document.querySelectorAll(".app-view").forEach((el) => {
    el.classList.remove("is-active", "swipe-transition-current", "swipe-transition-next");
  });
  const nextView = viewEls.get(id);
  if (nextView) nextView.classList.add("is-active");
  if (id === "start-parking-view") {
    emulateUserAtCumberlandOnStartMap = true;
  }
  if (id === "call-help-view" && routeDemoEnabled && parkedCarSet) {
    placeVolunteerStartNearUser();
  }
  if (id === "call-help-view") syncHelpNotePreview();
  setTimeout(() => {
    focusActiveMap();
    syncLeafletDemoLayers();
    if (id === "call-help-view" && routeDemoEnabled && parkedCarSet) {
      restartCallHelpRouteFollowAnimation();
    }
  }, 0);
}

function stopCancelCountdown() {
  if (cancelCountdownTimer) {
    clearInterval(cancelCountdownTimer);
    cancelCountdownTimer = null;
  }
}

function startCancelCountdown() {
  stopCancelCountdown();
  cancelCountdownValue = 3;
  const countdownEl = document.getElementById("cancel-countdown-value");
  const renderCountdown = () => {
    if (!countdownEl) return;
    const displayValue = Math.max(0, cancelCountdownValue);
    countdownEl.dataset.count = String(displayValue);
    const textEl = countdownEl.querySelector(".cancel-countdown-number");
    if (textEl) textEl.textContent = String(displayValue);
    else countdownEl.textContent = String(displayValue);
  };
  renderCountdown();
  cancelCountdownTimer = setInterval(() => {
    cancelCountdownValue -= 1;
    renderCountdown();
    if (cancelCountdownValue <= 0) {
      stopCancelCountdown();
      setActiveView("call-help-view");
    }
  }, 1000);
}

function openCancelConfirm(fromViewId) {
  cancelReturnViewId = fromViewId;
  setActiveView("cancel-confirm-view");
  startCancelCountdown();
}

function setOnboardingSlide(index) {
  onboardingSlideIndex = Math.max(0, Math.min(2, index));
  onboardingSlides.forEach((slide, slideIndex) => {
    const isCurrent = slideIndex === onboardingSlideIndex;
    slide.classList.toggle("is-active", isCurrent);
    slide.classList.toggle("active", isCurrent);
  });
  if (onboardingTrack) {
    onboardingTrack.style.transition = "transform 340ms cubic-bezier(0.22, 0.61, 0.36, 1)";
    onboardingTrack.style.transform = `translateX(-${onboardingSlideIndex * 100}%)`;
  }
}

function startParkingTimer() {
  parkingStartMs = Date.now();
  const timerEl = document.getElementById("parking-timer-readout");
  if (!timerEl) return;
  const renderTimer = () => {
    const elapsed = Math.max(0, Date.now() - parkingStartMs);
    const totalSec = Math.floor(elapsed / 1000);
    const h = String(Math.floor(totalSec / 3600)).padStart(2, "0");
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
    const s = String(totalSec % 60).padStart(2, "0");
    timerEl.textContent = `${h}:${m}:${s}`;
  };
  if (parkingTimerInterval) clearInterval(parkingTimerInterval);
  renderTimer();
  parkingTimerInterval = setInterval(renderTimer, 1000);
}

function initParkingNoteEditor() {
  const noteInput = document.getElementById("parking-note-input");
  const noteCount = document.getElementById("parking-note-count");
  if (!noteInput || !noteCount) return;
  /* Fresh app load: empty field and storage so nothing is pre-filled from a prior session. */
  clearParkingSessionNote();
  const syncCount = () => {
    setStoredParkingNote(noteInput.value);
    noteCount.textContent = `${noteInput.value.length}/200`;
    syncHelpNotePreview();
  };
  noteInput.addEventListener("input", syncCount);
  syncCount();
}

function initViewMap() {
  views.forEach((id) => {
    const el = document.getElementById(id);
    if (el) viewEls.set(id, el);
  });
}

function initOpeningTransition() {
  const appScreen = document.getElementById("app-screen");
  let touchStartY = 0;
  let touchStartX = 0;
  setTimeout(() => { if (activeViewId === "opening-view") setActiveView("onboarding-view"); }, 2500);
  if (!appScreen) return;
  appScreen.addEventListener("touchstart", (event) => {
    const touch = event.touches[0];
    touchStartY = touch.clientY;
    touchStartX = touch.clientX;
  }, { passive: true });
  appScreen.addEventListener("touchend", (event) => {
    if (activeViewId !== "opening-view") return;
    const touch = event.changedTouches[0];
    const deltaY = touch.clientY - touchStartY;
    const deltaX = touch.clientX - touchStartX;
    if (deltaY < -40 || deltaX < -40) setActiveView("onboarding-view");
  });
}

function initOnboarding() {
  const appScreen = document.getElementById("app-screen");
  const next1 = document.getElementById("onboarding-1-next-trigger");
  const next2 = document.getElementById("onboarding-2-next-trigger");
  const continueBtn = document.getElementById("onboarding-continue");
  if (!appScreen || !onboardingTrack) return;

  let isDragging = false;
  let dragStartX = 0;
  let startTranslatePct = 0;
  let startTime = 0;

  const beginDrag = (clientX) => {
    if (activeViewId !== "onboarding-view") return;
    isDragging = true;
    dragStartX = clientX;
    startTime = performance.now();
    startTranslatePct = onboardingSlideIndex * -100;
    onboardingTrack.style.transition = "none";
  };

  const moveDrag = (clientX) => {
    if (!isDragging) return;
    const deltaX = clientX - dragStartX;
    const percentDelta = (deltaX / appScreen.clientWidth) * 100;
    const raw = startTranslatePct + percentDelta;
    const clamped = Math.max(-200, Math.min(0, raw));
    onboardingTrack.style.transform = `translateX(${clamped}%)`;
  };

  const endDrag = (clientX) => {
    if (!isDragging) return;
    isDragging = false;
    const deltaX = clientX - dragStartX;
    const elapsed = Math.max(1, performance.now() - startTime);
    const velocity = Math.abs(deltaX) / elapsed;
    const isFlick = velocity > 0.42;
    const threshold = 40;
    if (deltaX < -threshold || (deltaX < 0 && isFlick)) setOnboardingSlide(onboardingSlideIndex + 1);
    else if (deltaX > threshold || (deltaX > 0 && isFlick)) setOnboardingSlide(onboardingSlideIndex - 1);
    else setOnboardingSlide(onboardingSlideIndex);
  };

  appScreen.addEventListener("touchstart", (event) => beginDrag(event.touches[0].clientX), { passive: true });
  appScreen.addEventListener("touchmove", (event) => moveDrag(event.touches[0].clientX), { passive: true });
  appScreen.addEventListener("touchend", (event) => endDrag(event.changedTouches[0].clientX));
  appScreen.addEventListener("mousedown", (event) => beginDrag(event.clientX));
  window.addEventListener("mousemove", (event) => moveDrag(event.clientX));
  window.addEventListener("mouseup", (event) => endDrag(event.clientX));
  appScreen.addEventListener("dragstart", (event) => event.preventDefault());

  if (next1) next1.addEventListener("click", () => setOnboardingSlide(1));
  if (next2) next2.addEventListener("click", () => setOnboardingSlide(2));
  if (continueBtn) continueBtn.addEventListener("click", () => setActiveView("allow-location-1-view"));
}

function initNavigation() {
  const show = (id) => () => setActiveView(id);

  const runSwipeToStartTransition = () => {
    if (swipeTransitionInProgress || activeViewId !== "swipe-begin-view") return;
    const appScreen = document.getElementById("app-screen");
    const swipeView = document.getElementById("swipe-begin-view");
    const destinationViewId = locationPermissionDeferred ? "location-required-view" : "start-parking-view";
    const startView = document.getElementById(destinationViewId);
    const swipeCar = swipeView?.querySelector(".swipe-car");
    if (!appScreen || !swipeView || !startView || !swipeCar) {
      setActiveView(destinationViewId);
      return;
    }
    swipeTransitionInProgress = true;
    const transitionMs = 920;

    const overlayCar = swipeCar.cloneNode(true);
    overlayCar.classList.remove("swipe-car");
    overlayCar.classList.add("car-transition-overlay");
    appScreen.appendChild(overlayCar);

    swipeView.classList.add("swipe-transition-current");
    startView.classList.add("is-active", "swipe-transition-next");

    requestAnimationFrame(() => appScreen.classList.add("is-transitioning"));

    window.setTimeout(() => {
      overlayCar.remove();
      appScreen.classList.remove("is-transitioning");
      swipeView.classList.remove("swipe-transition-current");
      startView.classList.remove("swipe-transition-next");
      setActiveView(destinationViewId);
      swipeTransitionInProgress = false;
    }, transitionMs + 40);
  };

  document.getElementById("allow-location-btn")?.addEventListener("click", () => {
    locationPermissionDeferred = false;
    setActiveView("allow-location-2-view");
  });
  document.getElementById("allow-later-btn")?.addEventListener("click", () => {
    locationPermissionDeferred = true;
    setActiveView("swipe-begin-view");
  });
  document.getElementById("location-required-allow-btn")?.addEventListener("click", () => {
    setActiveView("allow-location-2-view");
  });
  document.getElementById("location-required-not-now-btn")?.addEventListener("click", () => {
    setActiveView("swipe-begin-view");
  });
  document.querySelectorAll(".permission-option").forEach((btn) => {
    btn.addEventListener("click", () => {
      locationPermissionDeferred = false;
      const next = btn.getAttribute("data-next");
      if (next) setActiveView(next);
    });
  });

  let swipeTouchStartY = 0;
  let swipeTouchEndY = 0;
  let swipeBeginMouseStartY = null;
  const swipeView = document.getElementById("swipe-begin-view");
  swipeView?.addEventListener("touchstart", (event) => { swipeTouchStartY = event.touches[0].clientY; }, { passive: true });
  swipeView?.addEventListener("touchend", (event) => {
    if (activeViewId !== "swipe-begin-view") return;
    swipeTouchEndY = event.changedTouches[0].clientY;
    const deltaY = swipeTouchEndY - swipeTouchStartY;
    if (deltaY < -50) runSwipeToStartTransition();
  });
  swipeView?.addEventListener("mousedown", (event) => { swipeBeginMouseStartY = event.clientY; });
  swipeView?.addEventListener("mouseup", (event) => {
    if (activeViewId !== "swipe-begin-view" || swipeBeginMouseStartY == null) return;
    const deltaY = event.clientY - swipeBeginMouseStartY;
    swipeBeginMouseStartY = null;
    if (deltaY < -50) runSwipeToStartTransition();
  });
  swipeView?.addEventListener("mouseleave", () => { swipeBeginMouseStartY = null; });

  const swipePaddleBtn = document.getElementById("swipe-paddle-btn");
  swipePaddleBtn?.addEventListener("touchstart", (event) => { swipeTouchStartY = event.touches[0].clientY; }, { passive: true });
  swipePaddleBtn?.addEventListener("touchend", (event) => {
    swipeTouchEndY = event.changedTouches[0].clientY;
    const deltaY = swipeTouchEndY - swipeTouchStartY;
    if (deltaY < -50 && activeViewId === "swipe-begin-view") runSwipeToStartTransition();
  });

  document.getElementById("start-parking-btn")?.addEventListener("click", () => {
    parkedCarSet = true;
    emulateUserAtCumberlandOnStartMap = false;
    parkedCarCoord = { ...PARKED_CAR_FIXED_COORD };
    routeDemoEnabled = false;
    syncLeafletDemoLayers();
    setActiveView("parking-timer-view");
    focusActiveMap();
    startParkingTimer();
  });

  document.getElementById("timer-done-btn")?.addEventListener("click", () => {
    routeDemoEnabled = true;
    syncLeafletDemoLayers();
    setActiveView("call-help-view");
    focusActiveMap();
  });
  document.getElementById("help-safe-btn")?.addEventListener("click", show("made-safe-view"));

  document.getElementById("help-core-btn")?.addEventListener("click", () => {
    helpTapCount += 1;
    if (helpTapResetTimer) clearTimeout(helpTapResetTimer);
    helpTapResetTimer = setTimeout(() => { helpTapCount = 0; }, 900);
    if (helpTapCount >= 3) {
      helpTapCount = 0;
      setActiveView("loading-view");
    }
  });

  document.getElementById("loading-next-btn")?.addEventListener("click", show("walking-view"));
  document.getElementById("loading-cancel-btn")?.addEventListener("click", () => openCancelConfirm("loading-view"));
  document.getElementById("walk-cancel-btn")?.addEventListener("click", () => openCancelConfirm("walking-view"));
  document.getElementById("walk-safe-btn")?.addEventListener("click", show("made-safe-view"));
  document.getElementById("cancel-now-btn")?.addEventListener("click", () => {
    stopCancelCountdown();
    setActiveView("call-help-view");
  });
  document.getElementById("cancel-go-back-btn")?.addEventListener("click", () => {
    stopCancelCountdown();
    setActiveView(cancelReturnViewId);
  });
  document.getElementById("restart-flow-btn")?.addEventListener("click", () => {
    stopCancelCountdown();
    clearParkingSessionNote();
    setOnboardingSlide(0);
    setActiveView("opening-view");
  });
}

function getMapKitToken() {
  if (typeof window === "undefined") return "";
  if (typeof window.APPLE_MAPKIT_JWT === "string" && window.APPLE_MAPKIT_JWT.trim()) return window.APPLE_MAPKIT_JWT.trim();
  const metaToken = document.querySelector('meta[name="apple-mapkit-jwt"]')?.getAttribute("content") || "";
  if (metaToken.trim()) return metaToken.trim();
  return "";
}

function applyStaticMapFallback(mapEl) {
  if (!mapEl) return;
  mapEl.innerHTML = "";
  const fallbackSrc = mapEl.dataset.fallbackSrc;
  if (fallbackSrc) {
    mapEl.classList.add("map-canvas--fallback");
    mapEl.style.backgroundImage = `url("${fallbackSrc}")`;
  }
}

function makeCoordinate(lat, lng) {
  return new mapkit.Coordinate(lat, lng);
}

function mapPointForCoordinate(map, coordinate) {
  if (!map || !coordinate) return null;
  if (activeMapProvider === "apple") {
    if (!map.element || typeof map.convertCoordinateToPointOnPage !== "function") return null;
    const point = map.convertCoordinateToPointOnPage(makeCoordinate(coordinate.latitude, coordinate.longitude));
    const rect = map.element.getBoundingClientRect();
    return { x: point.x - rect.left, y: point.y - rect.top };
  }
  if (activeMapProvider === "leaflet" && window.L && typeof map.latLngToContainerPoint === "function") {
    const point = map.latLngToContainerPoint([coordinate.latitude, coordinate.longitude]);
    return { x: point.x, y: point.y };
  }
  return null;
}

function getMapIdForView(viewId) {
  if (viewId === "start-parking-view") return "map-start";
  if (viewId === "parking-timer-view") return "map-timer";
  if (viewId === "call-help-view") return "map-help";
  if (viewId === "walking-view") return "map-walking";
  return null;
}

function focusActiveMap() {
  if (activeMapProvider !== "leaflet" || !window.L) return;
  const activeMapId = getMapIdForView(activeViewId);
  if (!activeMapId) return;
  const map = mapInstances.get(activeMapId);
  if (!map) return;
  map.invalidateSize();
  const userPos = getEffectiveUserCoordForMap(activeMapId);
  const points = [[userPos.latitude, userPos.longitude]];
  if (parkedCarSet && (activeMapId === "map-timer" || activeMapId === "map-help" || activeMapId === "map-walking")) {
    points.push([parkedCarCoord.latitude, parkedCarCoord.longitude]);
  }
  if (activeMapId === "map-walking") {
    points.push([volunteerCoord.latitude, volunteerCoord.longitude]);
  }
  if (routeDemoEnabled && points.length > 1) {
    if (activeMapId === "map-help") {
      map.fitBounds(points, {
        paddingTopLeft: window.L.point(28, 24),
        paddingBottomRight: window.L.point(28, 108),
        maxZoom: 14,
        animate: true,
        duration: 0.55
      });
    } else if (activeMapId === "map-walking") {
      map.fitBounds(points, {
        padding: [26, 26],
        maxZoom: 14,
        animate: true,
        duration: 0.55
      });
    } else {
      map.fitBounds(points, { padding: [38, 38], maxZoom: 16, animate: true, duration: 0.5 });
    }
  } else if (activeMapId === "map-help") {
    map.setView([userPos.latitude, userPos.longitude], 14, { animate: true, duration: 0.45 });
  } else if (activeMapId === "map-walking") {
    map.setView([userPos.latitude, userPos.longitude], 13, { animate: true, duration: 0.45 });
  } else {
    map.setView([userPos.latitude, userPos.longitude], 16, { animate: true, duration: 0.4 });
  }
}

function updateWalkingOverlayMarkers() {
  const walkingMap = mapInstances.get("map-walking");
  if (!walkingMap) return;
  const carEl = document.querySelector(".map-car-marker");
  const userEl = document.querySelector(".map-user-dot");
  const volunteerEl = document.querySelector(".map-volunteer-dot");
  const carPoint = mapPointForCoordinate(walkingMap, parkedCarCoord);
  const userPoint = mapPointForCoordinate(walkingMap, latestUserCoord);
  const volunteerPoint = mapPointForCoordinate(walkingMap, volunteerCoord);
  if (carEl && carPoint) {
    carEl.style.left = `${carPoint.x}px`;
    carEl.style.top = `${carPoint.y}px`;
    carEl.style.transform = "translate(-50%, -100%) rotate(-45deg)";
  }
  if (userEl && userPoint) {
    userEl.style.left = `${userPoint.x}px`;
    userEl.style.top = `${userPoint.y}px`;
    userEl.style.transform = "translate(-50%, -50%)";
  }
  if (volunteerEl && volunteerPoint) {
    volunteerEl.style.left = `${volunteerPoint.x}px`;
    volunteerEl.style.top = `${volunteerPoint.y}px`;
    volunteerEl.style.transform = "translate(-50%, -50%)";
  }
}

function updateWalkingRoute() {
  const walkingMap = mapInstances.get("map-walking");
  if (!walkingMap) return;
  if (activeMapProvider === "apple" && mapKitReady && window.mapkit?.PolylineOverlay) {
    if (walkingRouteOverlay) walkingMap.removeOverlay(walkingRouteOverlay);
    const coords = [
      makeCoordinate(latestUserCoord.latitude, latestUserCoord.longitude),
      makeCoordinate(parkedCarCoord.latitude, parkedCarCoord.longitude)
    ];
    walkingRouteOverlay = new mapkit.PolylineOverlay(coords, {
      style: new mapkit.Style({
        lineWidth: 4,
        strokeColor: "rgba(239, 69, 97, 0.85)",
        lineJoin: "round",
        lineCap: "round"
      })
    });
    walkingMap.addOverlay(walkingRouteOverlay);
    return;
  }
}

function createLeafletCarIcon() {
  if (!window.L) return null;
  const carSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="white" d="M12 4.2 14.2 8.5H9.8L12 4.2zm-6.2 9.3l1-3.8c.2-.7.75-1.2 1.45-1.2h9.5c.7 0 1.25.5 1.45 1.2l1 3.8H5.8zm.7 1.4h11v1.2H6.5v-1.2zm1.8 2.6a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 0 0-2.2 0zm8.4 0a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 0 0-2.2 0zM9.2 9.2h5.6c.35 0 .65.22.75.55L16 11.2H8l.45-1.45c.1-.33.4-.55.75-.55z"/></svg>`;
  return window.L.divIcon({
    className: "",
    html: `<span class="leaflet-parked-car-pin" role="img" aria-label="Parked car"><span class="leaflet-parked-car-pin__drop" aria-hidden="true"><span class="leaflet-parked-car-pin__car">${carSvg}</span></span></span>`,
    iconSize: [44, 52],
    iconAnchor: [22, 52]
  });
}

function createLeafletVolunteerIcon() {
  if (!window.L) return null;
  return window.L.divIcon({
    className: "leaflet-volunteer-marker-wrap",
    html: `<span class="leaflet-volunteer-pin">
      <span class="leaflet-volunteer-pulse" aria-hidden="true"></span>
      <span class="leaflet-volunteer-pulse leaflet-volunteer-pulse--delay" aria-hidden="true"></span>
      <span class="leaflet-volunteer-avatar"><img src="${volunteerImageSrc}" alt="" /></span>
    </span>`,
    iconSize: [44, 44],
    iconAnchor: [22, 22]
  });
}

function createLeafletUserLocationIcon() {
  if (!window.L) return null;
  return window.L.divIcon({
    className: "",
    html: '<span class="map-walking-user-pin"><span class="map-walking-user-pin__ring" aria-hidden="true"></span><span class="map-walking-user-pin__core"></span></span>',
    iconSize: [36, 36],
    iconAnchor: [18, 18]
  });
}

function straightRouteLatLngs() {
  return [
    [latestUserCoord.latitude, latestUserCoord.longitude],
    [parkedCarCoord.latitude, parkedCarCoord.longitude]
  ];
}

function setStraightRoutePolylines() {
  if (!window.L) return;
  const pts = straightRouteLatLngs();
  ["map-help", "map-walking"].forEach((slotId) => {
    const map = mapInstances.get(slotId);
    if (!map) return;
    let routeLayer = routeLayers.get(slotId);
    if (!routeLayer) {
      routeLayer = window.L.polyline(pts, {
        color: "#ef4561",
        weight: 4,
        opacity: 0.86,
        lineCap: "round",
        lineJoin: "round",
        smoothFactor: 1
      }).addTo(map);
      routeLayers.set(slotId, routeLayer);
    } else {
      routeLayer.setLatLngs(pts);
    }
  });
  if (routeDemoEnabled && parkedCarSet && activeViewId === "call-help-view") {
    restartCallHelpRouteFollowAnimation();
  }
}

function clearOsrmRouteDebounce() {
  if (osrmRouteDebounceTimer) {
    clearTimeout(osrmRouteDebounceTimer);
    osrmRouteDebounceTimer = null;
  }
}

function removeHelpWalkingRouteLayers() {
  stopCallHelpRouteFollow();
  ["map-help", "map-walking"].forEach((slotId) => {
    const map = mapInstances.get(slotId);
    if (!map || !routeLayers.has(slotId)) return;
    map.removeLayer(routeLayers.get(slotId));
    routeLayers.delete(slotId);
  });
}

function scheduleOsrmFootRouteUpdate() {
  clearOsrmRouteDebounce();
  osrmRouteDebounceTimer = setTimeout(() => {
    osrmRouteDebounceTimer = null;
    void fetchOsrmFootRouteForMaps();
  }, 420);
}

async function fetchOsrmFootRouteForMaps() {
  if (activeMapProvider !== "leaflet" || !window.L || !routeDemoEnabled || !parkedCarSet) return;
  const a = latestUserCoord;
  const b = parkedCarCoord;
  const key = `${a.latitude.toFixed(5)},${a.longitude.toFixed(5)}|${b.latitude.toFixed(5)},${b.longitude.toFixed(5)}`;
  if (key === lastOsrmRouteKey) return;
  const reqId = ++osrmRouteRequestId;
  setStraightRoutePolylines();
  let latLngs = null;
  try {
    const url = `https://router.project-osrm.org/route/v1/foot/${a.longitude},${a.latitude};${b.longitude},${b.latitude}?overview=full&geometries=geojson`;
    const res = await fetch(url, { mode: "cors" });
    if (!res.ok) throw new Error("osrm http");
    const data = await res.json();
    const coords = data?.routes?.[0]?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) throw new Error("osrm geom");
    latLngs = coords.map(([lng, lat]) => [lat, lng]);
  } catch {
    if (reqId !== osrmRouteRequestId) return;
    latLngs = straightRouteLatLngs();
  }
  if (reqId !== osrmRouteRequestId) return;
  if (!routeDemoEnabled || !parkedCarSet) return;
  lastOsrmRouteKey = key;
  ["map-help", "map-walking"].forEach((slotId) => {
    const map = mapInstances.get(slotId);
    if (!map) return;
    let routeLayer = routeLayers.get(slotId);
    if (!routeLayer) {
      routeLayer = window.L.polyline(latLngs, {
        color: "#ef4561",
        weight: 4,
        opacity: 0.86,
        lineCap: "round",
        lineJoin: "round",
        smoothFactor: 1
      }).addTo(map);
      routeLayers.set(slotId, routeLayer);
    } else {
      routeLayer.setLatLngs(latLngs);
    }
  });
  if (activeViewId === "call-help-view" && routeDemoEnabled && parkedCarSet) {
    restartCallHelpRouteFollowAnimation();
  }
}

function updateAllMapRegions() {
  mapSlots.forEach((slot) => {
    const map = mapInstances.get(slot.id);
    if (!map) return;
    const c = getEffectiveUserCoordForMap(slot.id);
    if (activeMapProvider === "apple") {
      map.region = new mapkit.CoordinateRegion(
        makeCoordinate(c.latitude, c.longitude),
        new mapkit.CoordinateSpan(slot.zoomDelta, slot.zoomDelta)
      );
    } else if (activeMapProvider === "leaflet" && typeof map.setView === "function") {
      const zoom = leafletZoomForSlot(slot.id);
      map.setView([c.latitude, c.longitude], zoom, { animate: true, duration: 0.5 });
    }
  });
}

function updateProviderUserMarkers() {
  if (activeMapProvider !== "leaflet" || !window.L) return;
  mapSlots.forEach((slot) => {
    const map = mapInstances.get(slot.id);
    if (!map) return;
    const c = getEffectiveUserCoordForMap(slot.id);
    const latLng = [c.latitude, c.longitude];
    let marker = userLocationLayers.get(slot.id);
    if (!marker) {
      marker = window.L.marker(latLng, {
        icon: createLeafletUserLocationIcon(),
        interactive: false,
        keyboard: false,
        zIndexOffset: 1250
      }).addTo(map);
      userLocationLayers.set(slot.id, marker);
      return;
    }
    marker.setLatLng(latLng);
    marker.setIcon(createLeafletUserLocationIcon());
    if (typeof marker.setZIndexOffset === "function") {
      marker.setZIndexOffset(1250);
    }
  });
}

function syncLeafletDemoLayers() {
  if (activeMapProvider !== "leaflet" || !window.L) return;
  mapSlots.forEach((slot) => {
    const map = mapInstances.get(slot.id);
    if (!map) return;

    // parked car marker appears after Start Parking and remains fixed.
    if (parkedCarSet && (slot.id === "map-timer" || slot.id === "map-help" || slot.id === "map-walking")) {
      let parkedMarker = parkedCarLayers.get(slot.id);
      if (!parkedMarker) {
        parkedMarker = window.L.marker([parkedCarCoord.latitude, parkedCarCoord.longitude], {
          icon: createLeafletCarIcon(),
          interactive: false,
          keyboard: false,
          zIndexOffset: 1200
        }).addTo(map);
        parkedCarLayers.set(slot.id, parkedMarker);
      } else {
        parkedMarker.setLatLng([parkedCarCoord.latitude, parkedCarCoord.longitude]);
      }
    } else if (parkedCarLayers.has(slot.id)) {
      map.removeLayer(parkedCarLayers.get(slot.id));
      parkedCarLayers.delete(slot.id);
    }
  });

  if (routeDemoEnabled && parkedCarSet) {
    scheduleOsrmFootRouteUpdate();
  } else {
    lastOsrmRouteKey = "";
    clearOsrmRouteDebounce();
    removeHelpWalkingRouteLayers();
  }

  const helpMap = mapInstances.get("map-help");
  const walkMap = mapInstances.get("map-walking");
  const showVolunteerOnHelp = false;

  if (walkMap && activeViewId === "walking-view") {
    let volunteerMarker = volunteerLayers.get("map-walking");
    if (!volunteerMarker) {
      volunteerMarker = window.L.marker([volunteerCoord.latitude, volunteerCoord.longitude], {
        icon: createLeafletVolunteerIcon(),
        interactive: false,
        keyboard: false,
        zIndexOffset: 1300
      }).addTo(walkMap);
      volunteerLayers.set("map-walking", volunteerMarker);
    } else {
      volunteerMarker.setLatLng([volunteerCoord.latitude, volunteerCoord.longitude]);
    }
  } else if (volunteerLayers.has("map-walking") && walkMap) {
    walkMap.removeLayer(volunteerLayers.get("map-walking"));
    volunteerLayers.delete("map-walking");
  }

  if (helpMap && showVolunteerOnHelp) {
    let helpVolunteer = volunteerLayers.get("map-help");
    if (!helpVolunteer) {
      helpVolunteer = window.L.marker([volunteerCoord.latitude, volunteerCoord.longitude], {
        icon: createLeafletVolunteerIcon(),
        interactive: false,
        keyboard: false,
        zIndexOffset: 1300
      }).addTo(helpMap);
      volunteerLayers.set("map-help", helpVolunteer);
    } else {
      helpVolunteer.setLatLng([volunteerCoord.latitude, volunteerCoord.longitude]);
    }
  } else if (volunteerLayers.has("map-help") && helpMap) {
    helpMap.removeLayer(volunteerLayers.get("map-help"));
    volunteerLayers.delete("map-help");
  }
}

function startVolunteerMovement() {
  if (volunteerMoveTimer) clearInterval(volunteerMoveTimer);
  volunteerMoveTimer = setInterval(() => {
    const factor = 0.16;
    volunteerCoord = {
      latitude: volunteerCoord.latitude + (latestUserCoord.latitude - volunteerCoord.latitude) * factor,
      longitude: volunteerCoord.longitude + (latestUserCoord.longitude - volunteerCoord.longitude) * factor
    };
    updateWalkingOverlayMarkers();
    updateWalkingRoute();
    updateProviderUserMarkers();
    syncLeafletDemoLayers();
  }, 1500);
}

function initGeolocationTracking() {
  if (!("geolocation" in navigator)) return;
  geoWatchId = navigator.geolocation.watchPosition(
    (position) => {
      latestUserCoord = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude
      };
      updateAllMapRegions();
      updateWalkingOverlayMarkers();
      updateWalkingRoute();
      updateProviderUserMarkers();
      syncLeafletDemoLayers();
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 }
  );
}

function initAppleMapsIntegration() {
  const token = getMapKitToken();
  if (!window.mapkit || !token) return false;

  mapkit.init({
    authorizationCallback: (done) => done(token)
  });
  mapKitReady = true;
  activeMapProvider = "apple";
  document.getElementById("app-screen")?.classList.remove("using-leaflet-map-markers");

  mapSlots.forEach((slot) => {
    const mapEl = document.getElementById(slot.id);
    if (!mapEl) return;
    mapEl.classList.remove("map-canvas--fallback");
    mapEl.style.backgroundImage = "";
    const map = new mapkit.Map(mapEl, {
      showsCompass: mapkit.FeatureVisibility.Hidden,
      showsScale: mapkit.FeatureVisibility.Hidden,
      showsMapTypeControl: false
    });
    map.showsUserLocation = true;
    map.tintColor = "#ef4561";
    map.colorScheme = mapkit.Map.ColorSchemes.Light;
    map.region = new mapkit.CoordinateRegion(
      makeCoordinate(defaultCenterCoord.latitude, defaultCenterCoord.longitude),
      new mapkit.CoordinateSpan(slot.zoomDelta, slot.zoomDelta)
    );
    map.addEventListener("region-change-end", updateWalkingOverlayMarkers);
    mapInstances.set(slot.id, map);
  });

  updateAllMapRegions();
  updateWalkingOverlayMarkers();
  updateWalkingRoute();
  updateProviderUserMarkers();
  initGeolocationTracking();
  startVolunteerMovement();
  window.addEventListener("resize", updateWalkingOverlayMarkers);
  return true;
}

function initLeafletMapsIntegration() {
  if (!window.L) return false;
  activeMapProvider = "leaflet";
  mapKitReady = false;
  document.getElementById("app-screen")?.classList.add("using-leaflet-map-markers");

  mapSlots.forEach((slot) => {
    const mapEl = document.getElementById(slot.id);
    if (!mapEl) return;
    mapEl.classList.remove("map-canvas--fallback");
    mapEl.style.backgroundImage = "";
    const zoom = leafletZoomForSlot(slot.id);
    const map = window.L.map(mapEl, {
      zoomControl: false,
      attributionControl: true,
      scrollWheelZoom: true,
      dragging: true,
      touchZoom: true,
      doubleClickZoom: true,
      boxZoom: false,
      keyboard: false,
      tap: true
    }).setView([defaultCenterCoord.latitude, defaultCenterCoord.longitude], zoom);

    window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap"
    }).addTo(map);

    map.on("move zoom", () => {
      updateProviderUserMarkers();
      syncLeafletDemoLayers();
    });
    mapInstances.set(slot.id, map);
  });

  updateAllMapRegions();
  updateWalkingOverlayMarkers();
  updateWalkingRoute();
  updateProviderUserMarkers();
  syncLeafletDemoLayers();
  initGeolocationTracking();
  startVolunteerMovement();
  window.addEventListener("resize", focusActiveMap);
  return true;
}

function initMapExperience() {
  const mapElements = mapSlots.map((slot) => document.getElementById(slot.id)).filter(Boolean);
  if (!mapElements.length) return;
  if (initAppleMapsIntegration()) return;
  if (initLeafletMapsIntegration()) return;
  mapElements.forEach((mapEl) => applyStaticMapFallback(mapEl));
}

initViewMap();
setOnboardingSlide(0);
updateStatusTime();
syncTimeFromApi();
setInterval(updateStatusTime, 30000);
setInterval(syncTimeFromApi, 5 * 60 * 1000);
initOpeningTransition();
initOnboarding();
initNavigation();
initParkingNoteEditor();
initMapExperience();
