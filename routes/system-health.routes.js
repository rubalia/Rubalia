"use strict";

const express = require("express");
const os = require("os");

const pool = require("../config/database");
const { authenticateToken } = require("../middleware/auth");

const router = express.Router();

/*
|--------------------------------------------------------------------------
| ADMIN AUTHENTICATION
|--------------------------------------------------------------------------
| Only the main administrator can access System Health.
*/

router.use(authenticateToken);

router.use((req, res, next) => {
  const role = String(req.auth?.role || "").toLowerCase();

  if (role !== "admin") {
    return res.status(403).json({
      success: false,
      message: "Main Admin access required."
    });
  }

  next();
});


/*
|--------------------------------------------------------------------------
| HELPER FUNCTIONS
|--------------------------------------------------------------------------
*/

function getProcessMemory() {
  const memory = process.memoryUsage();

  return {
    rss: Math.round(memory.rss / 1024 / 1024),
    heapTotal: Math.round(memory.heapTotal / 1024 / 1024),
    heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
    external: Math.round(memory.external / 1024 / 1024)
  };
}

function getUptime(seconds) {
  const total = Math.floor(Number(seconds) || 0);

  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  return {
    days,
    hours,
    minutes,
    seconds: secs,
    formatted: `${days}d ${hours}h ${minutes}m ${secs}s`
  };
}

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}


/*
|--------------------------------------------------------------------------
| GET SYSTEM HEALTH
|--------------------------------------------------------------------------
| GET /api/admin/system-health
|--------------------------------------------------------------------------
*/

router.get("/", async (req, res) => {
  const serverStartedAt = process.hrtime.bigint();

  let database = {
    status: "checking",
    connected: false,
    responseTimeMs: null
  };

  let apiStats = {
    totalRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    requests24h: 0,
    errors24h: 0
  };

  let recentRequests = [];

  let databaseError = null;

  /*
  |--------------------------------------------------------------------------
  | DATABASE CONNECTION CHECK
  |--------------------------------------------------------------------------
  */

  try {
    const dbStartedAt = process.hrtime.bigint();

    await pool.query("SELECT 1 AS health_check");

    database.responseTimeMs = Number(
      (Number(process.hrtime.bigint() - dbStartedAt) / 1e6).toFixed(2)
    );

    database.status = "connected";
    database.connected = true;

  } catch (error) {
    database.status = "disconnected";
    database.connected = false;

    databaseError = error.message;

    console.error(
      "[SYSTEM HEALTH] Database connection failed:",
      error.message
    );
  }


  /*
  |--------------------------------------------------------------------------
  | API REQUEST STATISTICS
  |--------------------------------------------------------------------------
  | Uses the existing api_request_logs table.
  */

  if (database.connected) {
    try {
      const statsResult = await pool.query(`
        SELECT
          COUNT(*) AS total_requests,

          COUNT(*) FILTER (
            WHERE status_code < 400
          ) AS successful_requests,

          COUNT(*) FILTER (
            WHERE status_code >= 400
          ) AS failed_requests,

          COUNT(*) FILTER (
            WHERE created_at >= NOW() - INTERVAL '24 hours'
          ) AS requests_24h,

          COUNT(*) FILTER (
            WHERE created_at >= NOW() - INTERVAL '24 hours'
            AND status_code >= 400
          ) AS errors_24h

        FROM api_request_logs
      `);

      const stats = statsResult.rows[0] || {};

      apiStats = {
        totalRequests: Number(stats.total_requests || 0),
        successfulRequests: Number(stats.successful_requests || 0),
        failedRequests: Number(stats.failed_requests || 0),
        requests24h: Number(stats.requests_24h || 0),
        errors24h: Number(stats.errors_24h || 0)
      };

    } catch (error) {
      console.error(
        "[SYSTEM HEALTH] API statistics query failed:",
        error.message
      );
    }


    /*
    |--------------------------------------------------------------------------
    | RECENT API REQUESTS
    |--------------------------------------------------------------------------
    */

    try {
      const recentResult = await pool.query(`
        SELECT
          method,
          endpoint,
          status_code,
          response_time_ms,
          created_at

        FROM api_request_logs

        ORDER BY created_at DESC

        LIMIT 20
      `);

      recentRequests = recentResult.rows.map((row) => ({
        method: row.method,
        endpoint: row.endpoint,
        statusCode: Number(row.status_code || 0),
        responseTimeMs: Number(row.response_time_ms || 0),
        createdAt: row.created_at
      }));

    } catch (error) {
      console.error(
        "[SYSTEM HEALTH] Recent requests query failed:",
        error.message
      );
    }
  }


  /*
  |--------------------------------------------------------------------------
  | SERVER INFORMATION
  |--------------------------------------------------------------------------
  */

  const memory = getProcessMemory();

  const cpuInfo = {
    cores: os.cpus().length,
    loadAverage: os.loadavg().map((value) =>
      Number(value.toFixed(2))
    )
  };

  const processUptime = getUptime(process.uptime());
  const systemUptime = getUptime(os.uptime());

  const server = {
    status: "online",
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    environment: process.env.NODE_ENV || "development",
    processUptime,
    systemUptime,
    memory,
    cpu: cpuInfo
  };


  /*
  |--------------------------------------------------------------------------
  | FINAL RESPONSE
  |--------------------------------------------------------------------------
  */

  const overallStatus = database.connected
    ? "operational"
    : "degraded";

  return res.status(200).json({
    success: true,

    service: "RUBALIA NETWORK API",

    status: overallStatus,

    server,

    database,

    api: apiStats,

    recentRequests,

    checkedAt: new Date().toISOString(),

    responseTimeMs: Number(elapsedMs(serverStartedAt).toFixed(2)),

    message: database.connected
      ? "System health information loaded successfully."
      : "Server is running, but database connection is unavailable."
  });
});


module.exports = router;
