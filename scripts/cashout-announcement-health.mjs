const atlasPort = process.env.BACKEND_PORT || "4200";
const picassoPort = process.env.PICASSO_RELAY_HEALTH_PORT || "3300";
const token = process.env.PICASSO_ATLAS_TOKEN;
const failures = [];
if (!token || !/^\d{1,5}$/.test(atlasPort) || !/^\d{1,5}$/.test(picassoPort)) {
  console.error(JSON.stringify({ event: "cashout_announcement_health_failed", failures: ["invalid_monitor_configuration"] }));
  process.exitCode = 1;
} else {
  async function inspect(name, url, headers, checks) {
    try {
      const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error("Health endpoint unavailable");
      checks(await response.json());
    } catch {
      failures.push(name + "_unreachable");
    }
  }

  await Promise.all([
    inspect("atlas_delivery_health", "http://127.0.0.1:" + atlasPort + "/internal/v1/picasso-announcements/delivery-health",
      { Authorization: "Bearer " + token }, health => {
        if (health.workerReady !== true) failures.push("delivery_worker_unhealthy");
        if (health.failed > 0) failures.push("failed_deliveries:" + health.failed);
        if (health.unknown > 0) failures.push("delivery_reconciliation_required:" + health.unknown);
        if (health.stuck > 0) failures.push("stuck_deliveries:" + health.stuck);
      }),
    inspect("picasso_relay_health", "http://127.0.0.1:" + picassoPort + "/internal/announcement-relay-health", {}, health => {
      if (health.enabled !== true || health.healthy !== true) failures.push("relay_unhealthy");
      if (health.failed > 0) failures.push("failed_transport_events:" + health.failed);
      if (health.stuck > 0) failures.push("stuck_transport_events:" + health.stuck);
      if (health.retrying > 0) failures.push("relay_retries:" + health.retrying);
    })
  ]);

  if (failures.length) {
    console.error(JSON.stringify({ event: "cashout_announcement_health_failed", failures }));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ event: "cashout_announcement_health_ok" }));
  }
}
