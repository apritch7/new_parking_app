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
let madeSafeDurationInterval = null;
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

/** Parking session map: user dot walks along roads from parked car → live location (Leaflet). */
let parkingTimerRouteFollow = {
  active: false,
  latlngs: [],
  t: 0,
  rafId: null,
  startedAt: 0,
  durationMs: 52000
};
let parkingTimerWalkFetchId = 0;

/** Call for Help: move only the user marker along the route polyline (no volunteer on this map). */
let callHelpRouteFollow = {
  active: false,
  latlngs: [],
  t: 0,
  rafId: null,
  startedAt: 0,
  durationMs: 52000
};

/** Walking view: volunteer walks route to meet user (phase 1), then both escort to car (phase 3). */
let walkingRouteFollow = {
  active: false,
  latlngs: [],
  t: 0,
  userPathT: 0,
  volPathT: 0,
  volStartT: 0,
  phase1DurationMs: 0,
  rafId: null,
  startedAt: 0,
  durationMs: 72000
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
  if (
    slotId === "map-timer" &&
    parkingTimerRouteFollow.active &&
    parkingTimerRouteFollow.latlngs.length >= 2
  ) {
    const te = easeInOutCubic(parkingTimerRouteFollow.t);
    return interpolateAlongRouteLatLngs(parkingTimerRouteFollow.latlngs, te);
  }
  if (slotId === "map-help" && callHelpRouteFollow.active && callHelpRouteFollow.latlngs.length >= 2) {
    return interpolateAlongRouteLatLngs(callHelpRouteFollow.latlngs, callHelpRouteFollow.t);
  }
  if (slotId === "map-walking" && walkingRouteFollow.active && walkingRouteFollow.latlngs.length >= 2) {
    return interpolateAlongRouteLatLngs(walkingRouteFollow.latlngs, walkingRouteFollow.userPathT);
  }
  return latestUserCoord;
}

function easeInOutCubic(t) {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/** Smooth Hermite edge0..edge1 → [0,1]. */
function smoothstep01(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, edge1 === edge0 ? 0 : (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Closest point on polyline (pts: {lat,lng}[]) to coord; returns normalized arc-length t ∈ [0,1].
 * Uses equirectangular scaling on longitude for a stable metric.
 */
function closestPointOnRouteLatLngs(pts, coord) {
  if (!pts || pts.length === 0) return { t: 0, distSq: 0 };
  if (pts.length === 1) {
    const dLat = pts[0].lat - coord.latitude;
    const dLng = pts[0].lng - coord.longitude;
    return { t: 0, distSq: dLat * dLat + dLng * dLng };
  }
  const refLat = coord.latitude;
  const cosRef = Math.max(0.2, Math.cos((refLat * Math.PI) / 180));
  const px = coord.latitude;
  const py = coord.longitude * cosRef;

  const cumStart = [0];
  let totalLen = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b.lat - a.lat;
    const dy = (b.lng - a.lng) * cosRef;
    totalLen += Math.hypot(dx, dy);
    cumStart.push(totalLen);
  }
  if (totalLen < 1e-12) return { t: 0, distSq: 0 };

  let bestDistSq = Infinity;
  let bestAlong = 0;

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const ax = a.lat;
    const ay = a.lng * cosRef;
    const bx = b.lat;
    const by = b.lng * cosRef;
    const abx = bx - ax;
    const aby = by - ay;
    const apx = px - ax;
    const apy = py - ay;
    const ab2 = abx * abx + aby * aby;
    const u = ab2 < 1e-18 ? 0 : Math.max(0, Math.min(1, (apx * abx + apy * aby) / ab2));
    const cx = ax + u * abx;
    const cy = ay + u * aby;
    const dSq = (px - cx) ** 2 + (py - cy) ** 2;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      const segLen = Math.hypot(abx, aby);
      bestAlong = cumStart[i - 1] + u * segLen;
    }
  }
  return { t: Math.max(0, Math.min(1, bestAlong / totalLen)), distSq: bestDistSq };
}

/** Path t for volunteer (ahead) and user (behind) while escorting; offsets vanish near destination. */
const WALKING_ESCORT_TAIL_START = 0.84;
const WALKING_ESCORT_LEAD_T = 0.0052;
const WALKING_ESCORT_LAG_T = 0.0075;
const WALKING_VOL_START_T_MIN = 0.06;
const WALKING_VOL_START_T_MAX = 0.36;

function walkingEscortPathTs(uBase) {
  const u = Math.max(0, Math.min(1, uBase));
  const tailBlend = smoothstep01(WALKING_ESCORT_TAIL_START, 1, u);
  const lead = WALKING_ESCORT_LEAD_T * (1 - tailBlend);
  const lag = WALKING_ESCORT_LAG_T * (1 - tailBlend);
  return {
    volPathT: Math.min(1, u + lead),
    userPathT: Math.max(0, Math.min(1, u - lag))
  };
}

/** First 10s advance only a small path fraction (slow walk); remainder uses remaining duration. */
const WALKING_ROUTE_SLOW_PHASE_MS = 10000;
const WALKING_ROUTE_SLOW_PATH_FRACTION = 0.1;

function walkingRoutePathProgressFromElapsed(elapsedMs, totalDurationMs) {
  const e = Math.max(0, elapsedMs);
  const total = Math.max(WALKING_ROUTE_SLOW_PHASE_MS + 1, totalDurationMs);
  const p1 = WALKING_ROUTE_SLOW_PATH_FRACTION;
  if (e <= WALKING_ROUTE_SLOW_PHASE_MS) {
    return p1 * easeInOutCubic(e / WALKING_ROUTE_SLOW_PHASE_MS);
  }
  const rem = total - WALKING_ROUTE_SLOW_PHASE_MS;
  const frac = rem > 0 ? Math.min(1, (e - WALKING_ROUTE_SLOW_PHASE_MS) / rem) : 1;
  return p1 + (1 - p1) * easeInOutCubic(frac);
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

function stopWalkingRouteFollow() {
  if (walkingRouteFollow.rafId != null) {
    cancelAnimationFrame(walkingRouteFollow.rafId);
    walkingRouteFollow.rafId = null;
  }
  walkingRouteFollow.active = false;
  walkingRouteFollow.latlngs = [];
  walkingRouteFollow.t = 0;
  walkingRouteFollow.userPathT = 0;
  walkingRouteFollow.volPathT = 0;
  walkingRouteFollow.volStartT = 0;
  walkingRouteFollow.phase1DurationMs = 0;
}

function stopParkingTimerRouteFollow() {
  if (parkingTimerRouteFollow.rafId != null) {
    cancelAnimationFrame(parkingTimerRouteFollow.rafId);
    parkingTimerRouteFollow.rafId = null;
  }
  parkingTimerRouteFollow.active = false;
  parkingTimerRouteFollow.latlngs = [];
  parkingTimerRouteFollow.t = 0;
}

async function fetchOsrmFootLatLngPath(from, to) {
  const url = `https://router.project-osrm.org/route/v1/foot/${from.longitude},${from.latitude};${to.longitude},${to.latitude}?overview=full&geometries=geojson`;
  const res = await fetch(url, { mode: "cors" });
  if (!res.ok) throw new Error("osrm");
  const data = await res.json();
  const coords = data?.routes?.[0]?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) throw new Error("geom");
  return coords.map(([lng, lat]) => ({ lat, lng }));
}

async function beginParkingTimerWalkFromCar() {
  parkingTimerWalkFetchId += 1;
  const fetchId = parkingTimerWalkFetchId;
  stopParkingTimerRouteFollow();
  if (activeMapProvider !== "leaflet" || !window.L) return;
  if (activeViewId !== "parking-timer-view" || !parkedCarSet) return;
  const origin = { latitude: parkedCarCoord.latitude, longitude: parkedCarCoord.longitude };
  const dest = { ...latestUserCoord };
  let latlngs = [];
  try {
    latlngs = await fetchOsrmFootLatLngPath(origin, dest);
  } catch {
    latlngs = [
      { lat: origin.latitude, lng: origin.longitude },
      { lat: dest.latitude, lng: dest.longitude }
    ];
  }
  if (fetchId !== parkingTimerWalkFetchId) return;
  if (activeViewId !== "parking-timer-view" || !parkedCarSet) return;
  if (latlngs.length < 2) {
    latlngs = [
      { lat: origin.latitude, lng: origin.longitude },
      { lat: dest.latitude, lng: dest.longitude }
    ];
  }
  parkingTimerRouteFollow.latlngs = latlngs;
  parkingTimerRouteFollow.active = true;
  parkingTimerRouteFollow.t = 0;
  parkingTimerRouteFollow.startedAt = performance.now();
  parkingTimerRouteFollow.durationMs = Math.min(200000, Math.max(55000, latlngs.length * 220));
  updateProviderUserMarkers();

  const tick = () => {
    if (!parkingTimerRouteFollow.active || activeViewId !== "parking-timer-view") {
      stopParkingTimerRouteFollow();
      updateProviderUserMarkers();
      return;
    }
    const elapsed = performance.now() - parkingTimerRouteFollow.startedAt;
    parkingTimerRouteFollow.t = Math.min(1, elapsed / parkingTimerRouteFollow.durationMs);
    updateProviderUserMarkers();
    const mapTimer = mapInstances.get("map-timer");
    if (mapTimer && parkingTimerRouteFollow.latlngs.length >= 2) {
      const te = easeInOutCubic(parkingTimerRouteFollow.t);
      const pos = interpolateAlongRouteLatLngs(parkingTimerRouteFollow.latlngs, te);
      mapTimer.panTo([pos.latitude, pos.longitude], { animate: false, noMoveStart: true });
    }
    if (parkingTimerRouteFollow.t < 1) {
      parkingTimerRouteFollow.rafId = requestAnimationFrame(tick);
    } else {
      parkingTimerRouteFollow.rafId = null;
      parkingTimerRouteFollow.active = false;
      parkingTimerRouteFollow.latlngs = [];
      parkingTimerRouteFollow.t = 0;
      updateProviderUserMarkers();
      focusActiveMap();
    }
  };
  parkingTimerRouteFollow.rafId = requestAnimationFrame(tick);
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
  callHelpRouteFollow.durationMs = Math.min(260000, Math.max(85000, flat.length * 300));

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
      mapHelp.panTo([pos.latitude, pos.longitude], { animate: false, noMoveStart: true });
    }
    if (callHelpRouteFollow.t < 1) {
      callHelpRouteFollow.rafId = requestAnimationFrame(tick);
    } else {
      callHelpRouteFollow.rafId = null;
    }
  };
  callHelpRouteFollow.rafId = requestAnimationFrame(tick);
}

function restartWalkingRouteFollowAnimation() {
  if (activeMapProvider !== "leaflet" || !window.L) return;
  if (activeViewId !== "walking-view" || !routeDemoEnabled || !parkedCarSet) {
    stopWalkingRouteFollow();
    return;
  }
  let flat = [];
  const layer = routeLayers.get("map-walking");
  if (layer && typeof layer.getLatLngs === "function") {
    flat = flattenLeafletRouteLatLngs(layer.getLatLngs());
  }
  if (flat.length < 2) {
    flat = straightRouteLatLngs().map(([lat, lng]) => ({ lat, lng }));
  }
  if (flat.length < 2) return;
  stopWalkingRouteFollow();
  walkingRouteFollow.latlngs = flat;
  walkingRouteFollow.active = true;
  walkingRouteFollow.t = 0;
  walkingRouteFollow.userPathT = 0;
  walkingRouteFollow.volPathT = 0;
  walkingRouteFollow.startedAt = performance.now();
  walkingRouteFollow.durationMs = Math.min(180000, Math.max(55000, flat.length * 260));

  const { t: nearestT } = closestPointOnRouteLatLngs(flat, volunteerCoord);
  let volStartT = Math.min(WALKING_VOL_START_T_MAX, Math.max(WALKING_VOL_START_T_MIN, nearestT));
  walkingRouteFollow.volStartT = volStartT;
  const volStartPt = interpolateAlongRouteLatLngs(flat, volStartT);
  volunteerCoord = { latitude: volStartPt.latitude, longitude: volStartPt.longitude };

  const totalMs = walkingRouteFollow.durationMs;
  const phase1Ms = Math.min(
    Math.round(totalMs * 0.46),
    Math.max(7500, Math.round(totalMs * 0.2 + volStartT * totalMs * 0.95))
  );
  walkingRouteFollow.phase1DurationMs = Math.min(phase1Ms, Math.max(5000, totalMs - 12000));

  const tick = () => {
    if (!walkingRouteFollow.active || activeViewId !== "walking-view" || !routeDemoEnabled) {
      stopWalkingRouteFollow();
      updateProviderUserMarkers();
      syncLeafletDemoLayers();
      updateWalkingOverlayMarkers();
      return;
    }
    const elapsed = performance.now() - walkingRouteFollow.startedAt;
    const totalMs = walkingRouteFollow.durationMs;
    const p1 = walkingRouteFollow.phase1DurationMs;
    const vol0 = walkingRouteFollow.volStartT;

    if (elapsed < p1 && p1 > 0) {
      const p = easeInOutCubic(elapsed / p1);
      walkingRouteFollow.volPathT = vol0 * (1 - p);
      walkingRouteFollow.userPathT = 0;
    } else {
      const phase3Ms = Math.max(1, totalMs - p1);
      const e3 = elapsed - p1;
      const uBase = walkingRoutePathProgressFromElapsed(e3, phase3Ms);
      const esc = walkingEscortPathTs(uBase);
      walkingRouteFollow.volPathT = esc.volPathT;
      walkingRouteFollow.userPathT = esc.userPathT;
    }

    const flatPts = walkingRouteFollow.latlngs;
    const uPos = interpolateAlongRouteLatLngs(flatPts, walkingRouteFollow.userPathT);
    const vPos = interpolateAlongRouteLatLngs(flatPts, walkingRouteFollow.volPathT);
    walkingRouteFollow.t = (walkingRouteFollow.userPathT + walkingRouteFollow.volPathT) / 2;
    updateProviderUserMarkers();
    syncLeafletDemoLayers();
    updateWalkingOverlayMarkers();
    const walkMap = mapInstances.get("map-walking");
    if (walkMap && flatPts.length >= 2) {
      walkMap.panTo([(uPos.latitude + vPos.latitude) / 2, (uPos.longitude + vPos.longitude) / 2], {
        animate: false,
        noMoveStart: true
      });
    }
    if (elapsed < walkingRouteFollow.durationMs) {
      walkingRouteFollow.rafId = requestAnimationFrame(tick);
    } else {
      walkingRouteFollow.rafId = null;
      latestUserCoord = { latitude: parkedCarCoord.latitude, longitude: parkedCarCoord.longitude };
      volunteerCoord = { latitude: parkedCarCoord.latitude, longitude: parkedCarCoord.longitude };
      stopWalkingRouteFollow();
      updateProviderUserMarkers();
      syncLeafletDemoLayers();
      updateWalkingOverlayMarkers();
      setActiveView("made-safe-view");
    }
  };
  walkingRouteFollow.rafId = requestAnimationFrame(tick);
}

function getWalkingVolunteerDisplayCoord() {
  if (walkingRouteFollow.active && walkingRouteFollow.latlngs.length >= 2) {
    return interpolateAlongRouteLatLngs(walkingRouteFollow.latlngs, walkingRouteFollow.volPathT);
  }
  return volunteerCoord;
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
/** Figma node 368:26 — "car location pin" (flat export, 42×42); tip at bottom center of asset */
const CAR_LOCATION_PIN_SRC = "assets/car-location-pin.png";
const CAR_LOCATION_PIN_W = 42;
const CAR_LOCATION_PIN_H = 42;

const PARKING_NOTE_STORAGE_KEY = "parkpal_parking_note";
const PARKING_SESSION_STARTED_MS_KEY = "parkpal_parking_session_started_ms";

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

function getParkingSessionStartedMs() {
  if (parkingStartMs != null) return parkingStartMs;
  try {
    const raw = localStorage.getItem(PARKING_SESSION_STARTED_MS_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Matches summary examples: `12m`, `1h 07m`, `2h 15m` (minutes zero-padded when hours ≥ 1). */
function formatParkingDurationForSummary(elapsedMs) {
  const totalMin = Math.max(0, Math.floor(elapsedMs / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 1) return `${m}m`;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

/** e.g. "Today, 5:38 PM" from the saved Start parking instant (local clock). */
function formatParkedAtSummary(startMs) {
  if (startMs == null) return "—";
  const start = new Date(startMs);
  if (Number.isNaN(start.getTime())) return "—";
  const now = new Date();
  const timeStr = start.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (start.toDateString() === now.toDateString()) return `Today, ${timeStr}`;
  const yest = new Date(now);
  yest.setDate(yest.getDate() - 1);
  if (start.toDateString() === yest.toDateString()) return `Yesterday, ${timeStr}`;
  const datePart = start.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  return `${datePart}, ${timeStr}`;
}

function updateMadeSafeParkingSummary() {
  const durationEl = document.getElementById("made-safe-parking-duration");
  const parkedAtEl = document.getElementById("made-safe-parked-at");
  const start = getParkingSessionStartedMs();
  const elapsed = start == null ? 0 : Math.max(0, Date.now() - start);
  if (durationEl) durationEl.textContent = formatParkingDurationForSummary(elapsed);
  if (parkedAtEl) parkedAtEl.textContent = formatParkedAtSummary(start);
}

function setActiveView(id) {
  if (!views.includes(id)) return;
  if (madeSafeDurationInterval) {
    clearInterval(madeSafeDurationInterval);
    madeSafeDurationInterval = null;
  }
  if (id !== "cancel-confirm-view") stopCancelCountdown();
  const previousViewId = activeViewId;
  activeViewId = id;
  if (previousViewId === "call-help-view" && id !== "call-help-view") {
    stopCallHelpRouteFollow();
  }
  if (previousViewId === "parking-timer-view" && id !== "parking-timer-view") {
    stopParkingTimerRouteFollow();
  }
  if (previousViewId === "walking-view" && id !== "walking-view") {
    stopWalkingRouteFollow();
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
  if (id === "walking-view" && routeDemoEnabled && parkedCarSet) {
    placeVolunteerStartNearUser();
  }
  if (id === "call-help-view") syncHelpNotePreview();
  setTimeout(() => {
    focusActiveMap();
    syncLeafletDemoLayers();
    if (id === "call-help-view" && routeDemoEnabled && parkedCarSet) {
      restartCallHelpRouteFollowAnimation();
    }
    if (id === "parking-timer-view") void beginParkingTimerWalkFromCar();
    if (id === "walking-view" && routeDemoEnabled && parkedCarSet) {
      void restartWalkingRouteFollowAnimation();
    }
  }, 0);
  if (id === "made-safe-view") {
    updateMadeSafeParkingSummary();
    madeSafeDurationInterval = setInterval(updateMadeSafeParkingSummary, 1000);
  }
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
  try {
    localStorage.setItem(PARKING_SESSION_STARTED_MS_KEY, String(parkingStartMs));
  } catch {
    /* ignore quota / private mode */
  }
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
  /* "Call" is intentionally inert in this build (no dial / navigation). */
  document.getElementById("walk-safe-btn")?.addEventListener("click", () => {});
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
    try {
      localStorage.removeItem(PARKING_SESSION_STARTED_MS_KEY);
    } catch {
      /* ignore */
    }
    parkingStartMs = null;
    if (parkingTimerInterval) {
      clearInterval(parkingTimerInterval);
      parkingTimerInterval = null;
    }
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
  if (activeMapId === "map-walking" && walkingRouteFollow.active) return;
  const map = mapInstances.get(activeMapId);
  if (!map) return;
  map.invalidateSize();
  if (activeMapId === "map-timer" && parkingTimerRouteFollow.active) return;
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
  const userPos = getEffectiveUserCoordForMap("map-walking");
  const userPoint = mapPointForCoordinate(walkingMap, userPos);
  const volCoord = getWalkingVolunteerDisplayCoord();
  const volunteerPoint = mapPointForCoordinate(walkingMap, volCoord);
  if (carEl && carPoint) {
    carEl.style.left = `${carPoint.x}px`;
    carEl.style.top = `${carPoint.y}px`;
    /* Pin tip (bottom center) sits on the route coordinate */
    carEl.style.transform = "translate(-50%, -100%)";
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
  return window.L.divIcon({
    className: "",
    html: `<span class="leaflet-car-location-pin" role="img" aria-label="Parked car"><img class="leaflet-car-location-pin__img" src="${CAR_LOCATION_PIN_SRC}" width="${CAR_LOCATION_PIN_W}" height="${CAR_LOCATION_PIN_H}" alt="" decoding="async" /></span>`,
    iconSize: [CAR_LOCATION_PIN_W, CAR_LOCATION_PIN_H],
    iconAnchor: [CAR_LOCATION_PIN_W / 2, CAR_LOCATION_PIN_H],
    popupAnchor: [0, -CAR_LOCATION_PIN_H]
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
  stopWalkingRouteFollow();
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
      if (slot.id === "map-timer" && parkingTimerRouteFollow.active) return;
      if (slot.id === "map-walking" && walkingRouteFollow.active) return;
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
    const volCoord = getWalkingVolunteerDisplayCoord();
    const volLatLng = [volCoord.latitude, volCoord.longitude];
    if (!volunteerMarker) {
      volunteerMarker = window.L.marker(volLatLng, {
        icon: createLeafletVolunteerIcon(),
        interactive: false,
        keyboard: false,
        zIndexOffset: 1300
      }).addTo(walkMap);
      volunteerLayers.set("map-walking", volunteerMarker);
    } else {
      volunteerMarker.setLatLng(volLatLng);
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
    if (walkingRouteFollow.active) return;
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
      if (walkingRouteFollow.active) {
        updateWalkingOverlayMarkers();
        return;
      }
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
