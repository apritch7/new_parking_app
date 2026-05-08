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
let geoWatchId = null;
let volunteerMoveTimer = null;
let walkingRouteOverlay = null;

const defaultCenterCoord = { latitude: 35.9546, longitude: -83.9292 };
const parkedCarCoord = { latitude: 35.9582, longitude: -83.9234 };
let latestUserCoord = { latitude: 35.9541, longitude: -83.9285 };
let volunteerCoord = { latitude: 35.9527, longitude: -83.9248 };
const mapInstances = new Map();

const mapSlots = [
  { id: "map-start", zoomDelta: 0.02 },
  { id: "map-timer", zoomDelta: 0.012 },
  { id: "map-help", zoomDelta: 0.012 },
  { id: "map-walking", zoomDelta: 0.012 }
];

const viewEls = new Map();
const onboardingTrack = document.getElementById("onboarding-track");
const onboardingDots = Array.from(document.querySelectorAll(".onboarding-dots .dot"));
const onboardingDotsWrap = document.querySelector(".onboarding-dots");

function syncHelpNotePreview() {
  const noteInput = document.getElementById("parking-note-input");
  const previewWrap = document.getElementById("help-note-preview");
  const previewText = document.getElementById("help-note-preview-text");
  if (!noteInput || !previewWrap || !previewText) return;
  const note = noteInput.value.trim();
  if (!note) {
    previewText.textContent = "";
    previewWrap.classList.add("is-hidden");
    return;
  }
  previewText.textContent = note;
  previewWrap.classList.remove("is-hidden");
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
  activeViewId = id;
  viewEls.forEach((el) => el.classList.remove("is-active"));
  const nextView = viewEls.get(id);
  if (nextView) nextView.classList.add("is-active");
  if (id === "call-help-view") syncHelpNotePreview();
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
    const textEl = countdownEl.querySelector("span");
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
  if (onboardingTrack) {
    onboardingTrack.style.transition = "transform 340ms cubic-bezier(0.22, 0.61, 0.36, 1)";
    onboardingTrack.style.transform = `translateX(-${onboardingSlideIndex * 100}%)`;
  }
  onboardingDots.forEach((dot, dotIndex) => {
    dot.classList.toggle("is-active", dotIndex === onboardingSlideIndex);
  });
  if (onboardingDotsWrap) onboardingDotsWrap.style.display = onboardingSlideIndex === 2 ? "none" : "flex";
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
  const syncCount = () => {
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
    setActiveView("parking-timer-view");
    startParkingTimer();
  });

  document.getElementById("timer-done-btn")?.addEventListener("click", show("call-help-view"));
  document.getElementById("cancel-help-btn")?.addEventListener("click", show("parking-timer-view"));

  document.getElementById("help-core-btn")?.addEventListener("click", () => {
    helpTapCount += 1;
    if (helpTapResetTimer) clearTimeout(helpTapResetTimer);
    helpTapResetTimer = setTimeout(() => { helpTapCount = 0; }, 900);
    if (helpTapCount >= 3) {
      helpTapCount = 0;
      setActiveView("loading-view");
      setTimeout(() => { if (activeViewId === "loading-view") setActiveView("walking-view"); }, 2500);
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

function renderMapFallback(mapEl, message) {
  if (!mapEl) return;
  mapEl.innerHTML = `<div class="mapkit-fallback">${message}</div>`;
}

function makeCoordinate(lat, lng) {
  return new mapkit.Coordinate(lat, lng);
}

function mapPointForCoordinate(map, coordinate) {
  if (!map || !coordinate || !map.element) return null;
  if (typeof map.convertCoordinateToPointOnPage !== "function") return null;
  const point = map.convertCoordinateToPointOnPage(makeCoordinate(coordinate.latitude, coordinate.longitude));
  const rect = map.element.getBoundingClientRect();
  return { x: point.x - rect.left, y: point.y - rect.top };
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
  if (!mapKitReady || !mapkit.PolylineOverlay) return;
  const walkingMap = mapInstances.get("map-walking");
  if (!walkingMap) return;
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
}

function updateAllMapRegions() {
  mapSlots.forEach((slot) => {
    const map = mapInstances.get(slot.id);
    if (!map) return;
    map.region = new mapkit.CoordinateRegion(
      makeCoordinate(latestUserCoord.latitude, latestUserCoord.longitude),
      new mapkit.CoordinateSpan(slot.zoomDelta, slot.zoomDelta)
    );
  });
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
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 }
  );
}

function initAppleMapsIntegration() {
  const token = getMapKitToken();
  const mapElements = mapSlots.map((slot) => document.getElementById(slot.id)).filter(Boolean);
  if (!mapElements.length) return;
  if (!window.mapkit || !token) {
    mapElements.forEach((mapEl) => {
      renderMapFallback(
        mapEl,
        "Apple Maps requires a MapKit token. Set `window.APPLE_MAPKIT_JWT` before loading the app to enable live interactive maps."
      );
    });
    return;
  }

  mapkit.init({
    authorizationCallback: (done) => done(token)
  });
  mapKitReady = true;

  mapSlots.forEach((slot) => {
    const mapEl = document.getElementById(slot.id);
    if (!mapEl) return;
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
  initGeolocationTracking();
  startVolunteerMovement();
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
initAppleMapsIntegration();
