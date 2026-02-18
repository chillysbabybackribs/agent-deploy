const runtimeStatus = document.getElementById("runtime-status");
const runtimeId = document.getElementById("runtime-id");
const jobsActive = document.getElementById("jobs-active");
const jobsResult = document.getElementById("jobs-result");
let lastRuntimeId = null;

function setRuntimeStatus(status, id) {
  const s = String(status ?? "disconnected");
  if (id) lastRuntimeId = String(id);
  runtimeStatus.textContent = s.charAt(0).toUpperCase() + s.slice(1);
  runtimeStatus.className = `value ${s === "connected" ? "good" : s === "error" ? "bad" : "warn"}`;
  runtimeId.textContent = lastRuntimeId ? `Runtime ${lastRuntimeId}` : "No runtime connected";
}

function updateAgentStats(payload) {
  const stats = payload?.stats || {};
  const queued = Number(stats.queued || 0);
  const running = Number(stats.running || 0);
  const completed = Number(stats.completed || 0);
  const failed = Number(stats.failed || 0);
  jobsActive.textContent = `${queued} / ${running}`;
  jobsResult.textContent = `${completed} / ${failed}`;
}

async function refreshStatus() {
  try {
    const status = await window.runtime.bridgeGetStatus();
    setRuntimeStatus(status?.status, status?.runtimeId);
  } catch {
    runtimeStatus.textContent = "Unavailable";
    runtimeStatus.className = "value bad";
  }
}

async function refreshAll() {
  try {
    const [status, agents] = await Promise.all([
      window.runtime.bridgeGetStatus(),
      window.runtime.agentsGetData(),
    ]);
    setRuntimeStatus(status?.status, status?.runtimeId);
    updateAgentStats(agents);
  } catch {
    runtimeStatus.textContent = "Unavailable";
    runtimeStatus.className = "value bad";
  }
}

window.runtime.onAgentsUpdated((payload) => updateAgentStats(payload));
window.runtime.onBridgeEvent((event) => {
  if (event?.type === "status") {
    setRuntimeStatus(event?.data?.status, event?.data?.runtimeId ?? null);
  }
});

refreshAll();

// Very low-frequency fallback in case no push events arrive.
setInterval(refreshStatus, 30000);
