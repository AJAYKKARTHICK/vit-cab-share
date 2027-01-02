const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");

const pool = new Pool(
  process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}
);
const otps = new Map(); // email -> OTP details
const hits = new Map(); // limit name -> times it was used

// true if this key was already used `max` times within the last `minutes`
function tooMany(key, max, minutes) {
  const recent = (hits.get(key) || []).filter((t) => Date.now() - t < minutes * 60000);
  if (recent.length >= max) return true;
  hits.set(key, [...recent, Date.now()]);
  return false;
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return JSON.parse(body);
}

function reply(res, status, text) {
  res.statusCode = status;
  res.end(text);
}

function todayInIndia() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

// Gmail API sends over HTTPS, from our own Gmail address
async function gmailAccessToken() {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: process.env.GMAIL_CLIENT_ID,
      client_secret: process.env.GMAIL_CLIENT_SECRET,
      refresh_token: process.env.GMAIL_REFRESH_TOKEN,
      grant_type: "refresh_token"
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error("Gmail login failed: " + data.error);
  return data.access_token; // short-lived pass
}

async function sendMail(to, subject, text) {
  const mail = [
    "From: VIT Cab Share <" + process.env.MAIL_USER + ">",
    "To: " + to,
    "Subject: " + subject,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    text
  ].join("\r\n");
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { Authorization: "Bearer " + await gmailAccessToken(), "content-type": "application/json" },
    body: JSON.stringify({ raw: Buffer.from(mail).toString("base64url") })
  });
  if (!response.ok) throw new Error("Email failed: " + (await response.text()));
}

// in-app alert now, email in the background so the user is not kept waiting
async function notify(to, message) {
  await pool.query("INSERT INTO notifications (email, text) VALUES ($1, $2)", [to, message]);
  sendMail(to, "VIT Cab Share", message).catch((error) => console.log(error.message));
}

// SQL for the distance in km between two points
function km(latA, lonA, latB, lonB) {
  return `6371 * acos(LEAST(1, cos(radians(${latA})) * cos(radians(${latB})) * cos(radians(${lonB}) - radians(${lonA}))
    + sin(radians(${latA})) * sin(radians(${latB}))))`;
}

const server = http.createServer(async (req, res) => {
  try {
    const isPost = req.method === "POST";
    const token = req.headers.authorization;
    let email; // logged-in user, if any
    if (token) {
      const found = await pool.query(
        "UPDATE sessions SET expires_at = now() + interval '30 days' WHERE token = $1 AND expires_at > now() RETURNING email", [token]);
      email = found.rows[0]?.email;
    }

    if (isPost && req.url === "/logout") {
      await pool.query("DELETE FROM sessions WHERE token = $1", [token || ""]);
      reply(res, 200, "Logged out");

    } else if (isPost && (req.url === "/send-otp" || req.url === "/verify-otp")) {
      const data = await readBody(req);
      const address = String(data.email).trim().toLowerCase();
      const saved = otps.get(address);

      if (!/^[a-z0-9._-]+@vitstudent\.ac\.in$/.test(address)) {
        reply(res, 400, "Use your VIT student email");
      } else if (req.url === "/send-otp") {
        if (saved && Date.now() - saved.sentAt < 60000) {
          return reply(res, 429, "Wait a minute before trying again");
        }
        const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
        if (tooMany("ip:" + ip, 10, 15) || tooMany("mail:" + address, 5, 60) || tooMany("all", 200, 1440)) {
          return reply(res, 429, "Too many OTP requests. Try again later.");
        }
        const otp = String(crypto.randomInt(100000, 1000000));
        otps.set(address, { otp, sentAt: Date.now(), tries: 0 });
        await sendMail(address, "Your Cab Share OTP", "Your OTP is " + otp + ". It is valid for 5 minutes.");
        reply(res, 200, "OTP sent. Check your inbox and spam.");
      } else if (saved && Date.now() - saved.sentAt < 300000 && ++saved.tries <= 5 && saved.otp === data.otp) {
        otps.delete(address);
        const newToken = crypto.randomUUID();
        await pool.query(
          "INSERT INTO sessions (token, email, expires_at) VALUES ($1, $2, now() + interval '30 days')",
          [newToken, address]);
        reply(res, 200, newToken);
      } else {
        reply(res, 400, "Wrong or expired OTP");
      }

    } else if (req.url === "/trips" && !isPost) {
      if (!email) return reply(res, 401, "Please verify your email first");
      const woman = (await pool.query("SELECT 1 FROM profiles WHERE email = $1 AND gender = 'woman'", [email])).rowCount > 0;
      // girls-only trips are sent only to women (and their owner)
      const result = await pool.query(
        `SELECT id, name, from_place AS "from", place, to_char(travel_date, 'YYYY-MM-DD') AS date,
         to_char(travel_time, 'HH24:MI') AS time, seats, girls_only AS "girlsOnly",
         COALESCE(owner_email = $2, false) AS mine,
         EXISTS (SELECT 1 FROM join_requests r WHERE r.trip_id = t.id
                 AND r.requester_email = $2 AND r.status = 'accepted') AS joined,
         (owner_email <> $2 AND seats > 0 AND EXISTS (SELECT 1 FROM trips m WHERE m.owner_email = $2
           AND m.travel_date = t.travel_date
           AND abs(extract(epoch FROM m.travel_time - t.travel_time)) <= 3600
           AND ${km("m.lat", "m.lon", "t.lat", "t.lon")} <= 2
           AND ${km("m.from_lat", "m.from_lon", "t.from_lat", "t.from_lon")} <= 2)) AS best
         FROM trips t WHERE travel_date >= $1 AND (NOT girls_only OR $3 OR owner_email = $2)
         ORDER BY best DESC NULLS LAST, travel_date, travel_time`,
        [todayInIndia(), email, woman]
      );
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result.rows));

    } else if (["/trips", "/join", "/requests", "/decide", "/cancel", "/messages", "/send", "/alerts", "/leave", "/report", "/profile"].includes(req.url)) {
      if (!email) return reply(res, 401, "Please verify your email first");

      if (req.url === "/trips") {
        const trip = await readBody(req);
        if (!trip.name?.trim() || trip.name.length > 50 || !trip.place?.trim() || trip.place.length > 200 || !trip.date || trip.date < todayInIndia() ||
            typeof trip.lat !== "number" || typeof trip.lon !== "number") {
          return reply(res, 400, "Invalid trip details");
        }
        if (!Number.isInteger(trip.seats) || trip.seats < 1 || trip.seats > 5) {
          return reply(res, 400, "Seats must be 1 to 5");
        }
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(trip.time)) {
          return reply(res, 400, "Choose a departure time");
        }
        if (!trip.from?.trim() || trip.from.length > 200 ||
            typeof trip.fromLat !== "number" || typeof trip.fromLon !== "number") {
          return reply(res, 400, "Choose a starting point");
        }
        const girlsOnly = trip.girlsOnly === true;
        const woman = (await pool.query("SELECT 1 FROM profiles WHERE email = $1 AND gender = 'woman'", [email])).rowCount > 0;
        if (girlsOnly && !woman) return reply(res, 403, "Only women can post girls-only rides");
        const repeat = await pool.query(
          `SELECT 1 FROM trips WHERE owner_email = $1 AND travel_date = $2 AND travel_time = $3
           AND from_place = $4 AND place = $5`,
          [email, trip.date, trip.time, trip.from, trip.place]
        );
        if (repeat.rowCount > 0) return reply(res, 400, "You already posted this trip");

        // same date, within 1 hour, and both ends within 2 km
        const matches = await pool.query(
          `SELECT name FROM trips WHERE travel_date = $3
           AND abs(extract(epoch FROM travel_time - $4::time)) <= 3600
           AND ${km("$1::float8", "$2::float8", "lat", "lon")} <= 2
           AND ${km("$5::float8", "$6::float8", "from_lat", "from_lon")} <= 2
           AND (NOT girls_only OR $7)`,
          [trip.lat, trip.lon, trip.date, trip.time, trip.fromLat, trip.fromLon, woman]
        );
        await pool.query(
          `INSERT INTO trips (name, place, travel_date, travel_time, lat, lon, owner_email, seats,
           from_place, from_lat, from_lon, girls_only) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [trip.name, trip.place, trip.date, trip.time, trip.lat, trip.lon, email, trip.seats,
           trip.from, trip.fromLat, trip.fromLon, girlsOnly]
        );
        reply(res, 201, JSON.stringify(matches.rows));

      } else if (req.url === "/alerts") {
        const { seen } = await readBody(req);
        if (seen) await pool.query("UPDATE notifications SET seen = true WHERE email = $1", [email]);
        const result = await pool.query(
          "SELECT text, seen FROM notifications WHERE email = $1 ORDER BY id DESC LIMIT 20", [email]);
        reply(res, 200, JSON.stringify(result.rows));

      } else if (req.url === "/leave") {
        const { tripId } = await readBody(req);
        if (!Number.isInteger(tripId)) return reply(res, 400, "Invalid trip");
        // one statement: remove the rider and free the seat together
        const left = await pool.query(
          `WITH gone AS (
             DELETE FROM join_requests WHERE trip_id = $1 AND requester_email = $2 AND status = 'accepted'
             RETURNING trip_id)
           UPDATE trips SET seats = seats + 1 FROM gone WHERE trips.id = gone.trip_id
           RETURNING trips.owner_email, trips.place`,
          [tripId, email]
        );
        if (left.rowCount === 0) return reply(res, 400, "You are not on this trip");
        await notify(left.rows[0].owner_email, "A rider left your trip to " + left.rows[0].place);
        reply(res, 200, "You left the trip");

      } else if (req.url === "/report") {
        const { tripId, reason } = await readBody(req);
        const why = String(reason || "").trim();
        if (!Number.isInteger(tripId) || why.length < 5 || why.length > 500) {
          return reply(res, 400, "Write a reason of 5 to 500 characters");
        }
        // keeps a copy of the details, so the report survives if the trip is deleted
        const saved = await pool.query(
          `INSERT INTO reports (trip_id, reporter_email, owner_email, place, reason)
           SELECT id, $2::text, owner_email, place, $3::text FROM trips
           WHERE id = $1 AND owner_email <> $2::text
           ON CONFLICT DO NOTHING`,
          [tripId, email, why]
        );
        if (saved.rowCount === 0) return reply(res, 400, "Already reported, or you can't report this trip");
        sendMail(process.env.MAIL_USER, "Cab Share report", "Trip " + tripId + " was reported: " + why)
          .catch((error) => console.log(error.message));
        reply(res, 201, "Report sent. Thank you.");

      } else if (req.url === "/profile") {
        const { gender } = await readBody(req);
        if (["woman", "man"].includes(gender)) { // saved once, cannot be changed
          await pool.query("INSERT INTO profiles (email, gender) VALUES ($1, $2) ON CONFLICT DO NOTHING", [email, gender]);
        }
        const found = await pool.query("SELECT gender FROM profiles WHERE email = $1", [email]);
        reply(res, 200, JSON.stringify({ gender: found.rows[0]?.gender || null }));

      } else if (req.url === "/join") {
        const { tripId } = await readBody(req);
        if (!Number.isInteger(tripId)) return reply(res, 400, "Invalid trip");
        const added = await pool.query(
          `INSERT INTO join_requests (trip_id, requester_email)
           SELECT id, $2::text FROM trips
           WHERE id = $1 AND owner_email <> $2::text AND seats > 0 AND travel_date >= $3
           AND (NOT girls_only OR EXISTS (SELECT 1 FROM profiles WHERE email = $2::text AND gender = 'woman'))
           ON CONFLICT DO NOTHING RETURNING trip_id`,
          [tripId, email, todayInIndia()]
        );
        if (added.rowCount === 0) return reply(res, 400, "You can't request this trip");
        const owner = await pool.query("SELECT owner_email FROM trips WHERE id = $1", [tripId]);
        await notify(owner.rows[0].owner_email, "Someone wants to join your trip. Check Requests.");
        reply(res, 201, "Request sent!");

      } else if (req.url === "/requests") {
        const result = await pool.query(
          `SELECT r.id, t.place, split_part(r.requester_email, '.', 1) AS who FROM join_requests r JOIN trips t ON t.id = r.trip_id
           WHERE t.owner_email = $1 AND r.status = 'pending' AND t.travel_date >= $2`,
          [email, todayInIndia()]
        );
        reply(res, 200, JSON.stringify(result.rows));

      } else if (req.url === "/cancel") {
        const { tripId } = await readBody(req);
        const riders = await pool.query(
          `SELECT r.requester_email FROM join_requests r JOIN trips t ON t.id = r.trip_id
           WHERE t.id = $1 AND t.owner_email = $2 AND r.status IN ('accepted', 'pending')`,
          [tripId, email]
        );
        const deleted = await pool.query("DELETE FROM trips WHERE id = $1 AND owner_email = $2", [tripId, email]);
        if (deleted.rowCount === 0) return reply(res, 403, "You can cancel only your own trip");
        for (const rider of riders.rows) {
          await notify(rider.requester_email, "A trip you joined or requested was cancelled.");
        }
        reply(res, 200, "Trip cancelled");

      } else if (req.url === "/messages" || req.url === "/send") {
        const { tripId, text } = await readBody(req);
        if (!Number.isInteger(tripId)) return reply(res, 400, "Invalid trip");
        // only the owner and accepted riders can read or send
        const allowed = await pool.query(
          `SELECT 1 FROM trips t WHERE t.id = $1 AND (t.owner_email = $2 OR EXISTS
           (SELECT 1 FROM join_requests r WHERE r.trip_id = t.id
            AND r.requester_email = $2 AND r.status = 'accepted'))`,
          [tripId, email]
        );
        if (allowed.rowCount === 0) return reply(res, 403, "You are not part of this trip");

        if (req.url === "/send") {
          const message = String(text || "").trim();
          if (!message || message.length > 500) return reply(res, 400, "Write 1 to 500 characters");
          await pool.query("INSERT INTO messages (trip_id, sender_email, text) VALUES ($1, $2, $3)",
            [tripId, email, message]);
          await pool.query(
            `INSERT INTO notifications (email, text)
             SELECT m.member, 'New chat message for your trip to ' || t.place FROM trips t,
             LATERAL (SELECT t.owner_email AS member UNION SELECT requester_email FROM join_requests
                      WHERE trip_id = t.id AND status = 'accepted') m
             WHERE t.id = $1 AND m.member <> $2`, [tripId, email]);
          reply(res, 201, "Sent");
        } else {
          const result = await pool.query(
            `SELECT split_part(sender_email, '.', 1) AS sender, text, sender_email = $2 AS mine,
             to_char(sent_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon HH24:MI') AS at
             FROM messages WHERE trip_id = $1 ORDER BY id`,
            [tripId, email]
          );
          reply(res, 200, JSON.stringify(result.rows));
        }

      } else {
        const { requestId, accept } = await readBody(req);
        const client = await pool.connect();
        let requester;
        try {
          await client.query("BEGIN");
          const found = await client.query(
            `SELECT r.trip_id, r.requester_email, t.seats FROM join_requests r
             JOIN trips t ON t.id = r.trip_id
             WHERE r.id = $1 AND t.owner_email = $2 AND r.status = 'pending' FOR UPDATE`,
            [requestId, email]
          );
          const row = found.rows[0];
          if (!row || (accept && row.seats < 1)) {
            await client.query("ROLLBACK");
            return reply(res, 400, "Request not available or cab is full");
          }
          await client.query("UPDATE join_requests SET status = $1 WHERE id = $2",
            [accept ? "accepted" : "rejected", requestId]);
          if (accept) await client.query("UPDATE trips SET seats = seats - 1 WHERE id = $1", [row.trip_id]);
          await client.query("COMMIT");
          requester = row.requester_email;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        if (accept) {
          await notify(requester, "Your request was accepted. Open the chat. Owner: " + email);
          await notify(email, "You accepted a rider: " + requester);
        } else {
          await notify(requester, "Your join request was not accepted.");
        }
        reply(res, 200, accept ? "Accepted" : "Rejected");
      }

    } else if (["/manifest.json", "/icon-192.png", "/icon-512.png"].includes(req.url)) {
      res.setHeader("Content-Type", req.url.endsWith(".png") ? "image/png" : "application/manifest+json");
      res.end(fs.readFileSync(path.join(__dirname, req.url.slice(1))));

    } else {
      const page = req.url === "/privacy" ? "privacy.html" : "index.html";
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(fs.readFileSync(path.join(__dirname, page)));
    }
  } catch (error) {
    console.log(error.message);
    reply(res, 500, "Something went wrong");
  }
});

const port = process.env.PORT || 3000; // the host chooses the port
server.listen(port, () => console.log("Server running on port " + port));
