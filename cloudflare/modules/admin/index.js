
"use strict";

import { handleAdminDashboard } from "./dashboard.js";

export async function handleAdminRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/admin/dashboard") {
    if (request.method.toUpperCase() !== "GET") {
      return new Response(
        JSON.stringify({
          success: false,
          message: "Method not allowed."
        }),
        {
          status: 405,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...headers
          }
        }
      );
    }

    const auth = await authenticate(request, env);

    if (!auth || auth.error) {
      return new Response(
        JSON.stringify({
          success: false,
          message: auth?.error || "Authentication required."
        }),
        {
          status: auth?.status || 401,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...headers
          }
        }
      );
    }

    return handleAdminDashboard(
      request,
      env,
      headers,
      auth.user
    );
  }

  return null;
}
