
"use strict";

/**
 * RUBALIA NETWORK
 * Team Management Module
 * Cloudflare Workers + D1
 *
 * Route:
 * GET /api/team
 *
 * Referral hierarchy:
 * users.id
 * users.sponsor_id
 *
 * Maximum depth: 10 levels
 */

const MAX_TEAM_RESULTS = 5000;
const MAX_LEVEL = 10;

/* =====================================================
   RESPONSE
===================================================== */

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers
    }
  });
}

/* =====================================================
   HELPERS
===================================================== */

function memberId(id) {
  return `RUB${String(id).padStart(6, "0")}`;
}

function normalize(value) {
  return String(value ?? "").trim().toLowerCase();
}

/* =====================================================
   AUTHENTICATION
===================================================== */

async function getAuthenticatedUser(
  request,
  env,
  authenticate,
  headers
) {
  try {
    const auth = await authenticate(request, env);

    if (!auth || auth.error || !auth.user) {
      return {
        error: json({
          success: false,
          message:
            auth?.error || "Authentication required."
        }, auth?.status || 401, headers)
      };
    }

    return {
      user: auth.user
    };

  } catch (error) {
    console.error(
      "Team authentication failed:",
      error
    );

    return {
      error: json({
        success: false,
        message: "Authentication check failed."
      }, 500, headers)
    };
  }
}

/* =====================================================
   REFERRAL TREE CTE

   Finds only the authenticated user's downline.

   Level 1:
   Direct referrals

   Level 2:
   Referrals of Level 1

   Maximum:
   Level 10

   Circular referral protection:
   visited
===================================================== */

const REFERRAL_TREE_CTE = `
  WITH RECURSIVE referral_tree (
    id,
    sponsor_id,
    level,
    visited
  ) AS (

    SELECT
      u.id,
      u.sponsor_id,
      1,
      ',' || CAST(u.id AS TEXT) || ','

    FROM users u

    WHERE u.sponsor_id = ?

    UNION ALL

    SELECT
      child.id,
      child.sponsor_id,
      parent.level + 1,

      parent.visited ||
        CAST(child.id AS TEXT) || ','

    FROM users child

    INNER JOIN referral_tree parent
      ON child.sponsor_id = parent.id

    WHERE parent.level < 10

      AND instr(
        parent.visited,
        ',' || CAST(child.id AS TEXT) || ','
      ) = 0
  )
`;

/* =====================================================
   GET TEAM MEMBERS

   GET /api/team
===================================================== */

async function getTeam(
  request,
  env,
  headers,
  authenticate
) {
  const auth = await getAuthenticatedUser(
    request,
    env,
    authenticate,
    headers
  );

  if (auth.error) {
    return auth.error;
  }

  const user = auth.user;

  if (
    !Number.isSafeInteger(Number(user.id)) ||
    Number(user.id) <= 0
  ) {
    return json({
      success: false,
      message: "Invalid member account."
    }, 401, headers);
  }

  if (normalize(user.role) === "admin") {
    return json({
      success: false,
      message:
        "Administrator accounts do not have a member team."
    }, 403, headers);
  }

  if (normalize(user.status) !== "active") {
    return json({
      success: false,
      message: "Your account is not active."
    }, 403, headers);
  }

  const currentUserId = Number(user.id);

  try {

    /* ================================================
       1. GET TEAM MEMBERS

       Only members inside this user's referral tree.

       Level is calculated dynamically.
       No users.level column is required.
    ================================================ */

    const membersResult = await env.DB.prepare(`
      ${REFERRAL_TREE_CTE}

      SELECT
        u.id,
        u.full_name,
        u.email,
        u.role,
        u.status,
        u.sponsor_id,
        u.avatar_url,
        u.created_at,
        u.updated_at,

        tree.level AS level,

        'RUB' ||
          printf('%06d', u.id)
          AS member_id,

        'RUB' ||
          printf('%06d', u.sponsor_id)
          AS sponsor_member_id

      FROM referral_tree tree

      INNER JOIN users u
        ON u.id = tree.id

      ORDER BY
        tree.level ASC,
        u.id ASC

      LIMIT ?
    `).bind(
      currentUserId,
      MAX_TEAM_RESULTS + 1
    ).all();

    const rawMembers =
      membersResult.results || [];

    const truncated =
      rawMembers.length > MAX_TEAM_RESULTS;

    const members = rawMembers
      .slice(0, MAX_TEAM_RESULTS)
      .map(row => ({
        id: Number(row.id),

        user_id: Number(row.id),

        member_id: row.member_id,

        memberId: row.member_id,

        full_name: row.full_name,

        fullName: row.full_name,

        name: row.full_name,

        email: row.email,

        role: row.role,

        status: row.status,

        sponsor_id:
          row.sponsor_id === null
            ? null
            : Number(row.sponsor_id),

        sponsorId:
          row.sponsor_id === null
            ? null
            : Number(row.sponsor_id),

        sponsor_member_id:
          row.sponsor_member_id || null,

        sponsorMemberId:
          row.sponsor_member_id || null,

        avatar_url:
          row.avatar_url || null,

        level: Number(row.level),

        level_number: Number(row.level),

        created_at: row.created_at,

        createdAt: row.created_at,

        updated_at: row.updated_at
      }));

    /* ================================================
       2. GET FULL LEVEL SUMMARY

       This query is independent of the display limit.

       Therefore level counts remain accurate even
       if the member response reaches its limit.
    ================================================ */

    const summaryResult = await env.DB.prepare(`
      ${REFERRAL_TREE_CTE}

      SELECT
        tree.level,

        COUNT(*) AS members,

        SUM(
          CASE
            WHEN LOWER(u.status) = 'active'
            THEN 1
            ELSE 0
          END
        ) AS active_members,

        SUM(
          CASE
            WHEN LOWER(u.status) != 'active'
            THEN 1
            ELSE 0
          END
        ) AS inactive_members

      FROM referral_tree tree

      INNER JOIN users u
        ON u.id = tree.id

      GROUP BY tree.level

      ORDER BY tree.level ASC
    `).bind(currentUserId).all();

    const summaryRows =
      summaryResult.results || [];

    /* ================================================
       3. BUILD 10 LEVEL SUMMARY

       Empty levels are also returned with zero.
    ================================================ */

    const summaryMap = new Map();

    for (const row of summaryRows) {
      summaryMap.set(
        Number(row.level),
        {
          members: Number(row.members || 0),

          activeMembers: Number(
            row.active_members || 0
          ),

          inactiveMembers: Number(
            row.inactive_members || 0
          )
        }
      );
    }

    const levelSummary = [];

    for (
      let level = 1;
      level <= MAX_LEVEL;
      level++
    ) {
      const found = summaryMap.get(level) || {
        members: 0,
        activeMembers: 0,
        inactiveMembers: 0
      };

      levelSummary.push({
        level,

        members: found.members,

        total: found.members,

        count: found.members,

        activeMembers: found.activeMembers,

        inactiveMembers: found.inactiveMembers
      });
    }

    /* ================================================
       4. TOTAL COUNTS
    ================================================ */

    let totalMembers = 0;

    let activeMembers = 0;

    let inactiveMembers = 0;

    for (const item of levelSummary) {
      totalMembers += item.members;

      activeMembers += item.activeMembers;

      inactiveMembers += item.inactiveMembers;
    }

    const directMembers =
      levelSummary[0]?.members || 0;

    /* ================================================
       5. RESPONSE
    ================================================ */

    return json({
      success: true,

      members,

      team: members,

      users: members,

      totalMembers,

      directMembers,

      activeMembers,

      inactiveMembers,

      membersReturned: members.length,

      maxMembersReturned: MAX_TEAM_RESULTS,

      truncated,

      levelSummary,

      levels: levelSummary,

      currentMember: {
        id: currentUserId,

        memberId: memberId(currentUserId),

        full_name: user.full_name,

        email: user.email,

        role: user.role,

        status: user.status
      },

      message: truncated
        ? "Team loaded. Display results are limited to 5000 members."
        : "Team loaded successfully."

    }, 200, headers);

  } catch (error) {
    console.error(
      "Team loading failed:",
      error
    );

    return json({
      success: false,
      message: "Unable to load team information."
    }, 500, headers);
  }
}

/* =====================================================
   MAIN TEAM ROUTER
===================================================== */

export async function handleTeamRoutes(
  request,
  env,
  headers,
  authenticate
) {
  const url = new URL(request.url);

  const path = url.pathname;

  const method = request.method.toUpperCase();

  if (path !== "/api/team") {
    return null;
  }

  if (method !== "GET") {
    return json({
      success: false,
      message: "Method not allowed."
    }, 405, headers);
  }

  if (!env.DB) {
    return json({
      success: false,
      message: "Database connection unavailable."
    }, 503, headers);
  }

  return getTeam(
    request,
    env,
    headers,
    authenticate
  );
}
