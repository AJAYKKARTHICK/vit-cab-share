const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { Pool } = require("pg");

const pool = new Pool();
const mailer = nodemailer.createTransport({
  service: "gmail",
  auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS }
});
const otps = new Map();     // email -> OTP details
const sessions = new Map(); // token -> email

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

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && (req.url === "/send-otp" || req.url === "/verify-otp")) {
      const data = await readBody(req);
      const email = String(data.email).trim().toLowerCase();
      const saved = otps.get(email);

      if (!/^[a-z0-9._-]+@vitstudent\.ac\.in$/.test(email)) {
        reply(res, 400, "Use your VIT student email");
      } else if (req.url === "/send-otp") {
        if (saved && Date.now() - saved.sentAt < 60000) {
          return reply(res, 429, "Wait a minute before trying again");
        }
        const otp = String(crypto.randomInt(100000, 1000000));
        otps.set(email, { otp, sentAt: Date.now(), tries: 0 });
        await mailer.sendMail({
          from: process.env.MAIL_USER,
          to: email,
          subject: "Your Cab Share OTP",
          text: "Your OTP is " + otp + ". It is valid for 5 minutes."
        });
        reply(res, 200, "OTP sent. Check your inbox and spam.");
      } else if (saved && Date.now() - saved.sentAt < 300000 && ++saved.tries <= 5 && saved.otp === data.otp) {
        otps.delete(email);
        const token = crypto.randomUUID();
        sessions.set(token, email);
        reply(res, 200, token);
      } else {
        reply(res, 400, "Wrong or expired OTP");
      }
      } else if (req.url === "/requests") {
  const email = sessions.get(req.headers.authorization);
  if (!email) return reply(res, 401, "Please verify your email first");
  const result = await pool.query(
    `SELECT r.id, t.place FROM join_requests r JOIN trips t ON t.id = r.trip_id
     WHERE t.owner_email = $1 AND r.status = 'pending'`, [email]);
  reply(res, 200, JSON.stringify(result.rows));
} else if (req.url === "/decide" && req.method === "POST") {
  const email = sessions.get(req.headers.authorization);
  if (!email) return reply(res, 401, "Please verify your email first");
  const { requestId, accept } = await readBody(req);
  const client = await pool.connect();
  let requester;
  try {
    await client.query("BEGIN");
    const found = await client.query(
      `SELECT r.trip_id, r.requester_email, t.seats FROM join_requests r
       JOIN trips t ON t.id = r.trip_id
       WHERE r.id = $1 AND t.owner_email = $2 AND r.status = 'pending' FOR UPDATE`,
      [requestId, email]);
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
    await mailer.sendMail({ from: process.env.MAIL_USER, to: requester, subject: "Cab request accepted", text: "Contact the trip owner: " + email });
    await mailer.sendMail({ from: process.env.MAIL_USER, to: email, subject: "You accepted a rider", text: "Contact the rider: " + requester });
  }
  reply(res, 200, accept ? "Accepted" : "Rejected");
    } else if (req.url === "/join" && req.method === "POST") {
      const email = sessions.get(req.headers.authorization);
      if (!email) return reply(res, 401, "Please verify your email first");
      const { tripId } = await readBody(req);
      if (!Number.isInteger(tripId)) return reply(res, 400, "Invalid trip");

      const added = await pool.query(
        `INSERT INTO join_requests (trip_id, requester_email)
         SELECT id, $2::text FROM trips
         WHERE id = $1 AND owner_email <> $2::text AND seats > 0 AND travel_date >= $3
         ON CONFLICT DO NOTHING RETURNING trip_id`,
        [tripId, email, todayInIndia()]
      );
      if (added.rowCount === 0) return reply(res, 400, "You can't request this trip");

      const owner = await pool.query("SELECT owner_email FROM trips WHERE id = $1", [tripId]);
      await mailer.sendMail({
        from: process.env.MAIL_USER,
        to: owner.rows[0].owner_email,
        subject: "New Cab Share join request",
        text: "A verified VIT student wants to join your trip."
      });
      reply(res, 201, "Request sent!");
    } else if (req.url === "/trips" && req.method === "POST") {
      const email = sessions.get(req.headers.authorization);
      if (!email) return reply(res, 401, "Please verify your email first");

      const trip = await readBody(req);
      if (!trip.name?.trim() || !trip.place?.trim() || !trip.date || trip.date < todayInIndia() ||
          typeof trip.lat !== "number" || typeof trip.lon !== "number") {
        return reply(res, 400, "Invalid trip details");
      }
      if (!Number.isInteger(trip.seats) || trip.seats < 1 || trip.seats > 5) {
        return reply(res, 400, "Seats must be 1 to 5");
      }
      const matches = await pool.query(
        `SELECT name FROM trips WHERE travel_date = $3 AND
         6371 * acos(LEAST(1, cos(radians($1)) * cos(radians(lat)) * cos(radians(lon) - radians($2))
         + sin(radians($1)) * sin(radians(lat)))) <= 2`,
        [trip.lat, trip.lon, trip.date]
      );
      await pool.query(
        "INSERT INTO trips (name, place, travel_date, lat, lon, owner_email, seats) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [trip.name, trip.place, trip.date, trip.lat, trip.lon, email, trip.seats]
      );
      reply(res, 201, JSON.stringify(matches.rows));
    } else if (req.url === "/trips") {
      const result = await pool.query(
        "SELECT id, name, place, to_char(travel_date, 'YYYY-MM-DD') AS date, seats FROM trips ORDER BY travel_date"
      );
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result.rows));
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(fs.readFileSync(path.join(__dirname, "index.html")));
    }
  } catch (error) {
    console.log(error.message);
    reply(res, 500, "Something went wrong");
  }
});

server.listen(3000, () => console.log("Server running at http://localhost:3000"));
