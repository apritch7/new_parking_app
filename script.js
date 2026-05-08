let timeOffsetMs = 0;

const views = [
  "opening-view",
  "onboarding-view",
  "allow-location-1-view",
  "allow-location-2-view",
  "swipe-begin-view",
  "start-parking-view",
  "parking-timer-view",
  "call-help-view",
  "loading-view",
  "walking-view",
  "made-safe-view"
];

let activeViewId = "opening-view";
let onboardingSlideIndex = 0;
let helpTapCount = 0;
let helpTapResetTimer = null;
let parkingStartMs = null;
let parkingTimerInterval = null;
let swipeTransitionInProgress = false;

const viewEls = new Map();
const onboardingTrack = document.getElementById("onboarding-track");
const onboardingDots = Array.from(document.querySelectorAll(".onboarding-dots .dot"));
const onboardingDotsWrap = document.querySelector(".onboarding-dots");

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
  activeViewId = id;
  viewEls.forEach((el) => el.classList.remove("is-active"));
  const nextView = viewEls.get(id);
  if (nextView) nextView.classList.add("is-active");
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
  const syncCount = () => { noteCount.textContent = `${noteInput.value.length}/200`; };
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
    const startView = document.getElementById("start-parking-view");
    const swipeCar = swipeView?.querySelector(".swipe-car");
    if (!appScreen || !swipeView || !startView || !swipeCar) {
      setActiveView("start-parking-view");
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
      setActiveView("start-parking-view");
      swipeTransitionInProgress = false;
    }, transitionMs + 40);
  };

  document.getElementById("allow-location-btn")?.addEventListener("click", show("allow-location-2-view"));
  document.getElementById("allow-later-btn")?.addEventListener("click", show("swipe-begin-view"));
  document.querySelectorAll(".permission-option").forEach((btn) => {
    btn.addEventListener("click", () => {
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
  document.getElementById("loading-cancel-btn")?.addEventListener("click", show("call-help-view"));
  document.getElementById("walk-cancel-btn")?.addEventListener("click", show("call-help-view"));
  document.getElementById("walk-safe-btn")?.addEventListener("click", show("made-safe-view"));
  document.getElementById("restart-flow-btn")?.addEventListener("click", () => {
    setOnboardingSlide(0);
    setActiveView("opening-view");
  });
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
