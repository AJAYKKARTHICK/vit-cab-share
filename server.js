const http = require("http");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const pool = new Pool(); // connects using the details in .env

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/trips" && req.method === "POST") {
      // Save a new trip
      let body = "";
      for await (const chunk of req) body += chunk;
      const trip = JSON.parse(body);
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

      if (!trip.name?.trim() || !trip.place?.trim() || !trip.date || trip.date < today) {
        res.statusCode = 400;
        res.end("Invalid trip details");
        return;
    }
      const matches = await pool.query(
       "SELECT name FROM trips WHERE LOWER(place) = LOWER($1) AND travel_date = $2",
        [trip.place, trip.date]
      );
      await pool.query(
        "INSERT INTO trips (name, place, travel_date) VALUES ($1, $2, $3)",
        [trip.name, trip.place, trip.date]
    );
    res.statusCode = 201;
    res.end(JSON.stringify(matches.rows));
    } else if (req.url === "/trips") {
      // Send all trips
      const result = await pool.query(
        "SELECT name, place, to_char(travel_date, 'YYYY-MM-DD') AS date FROM trips ORDER BY travel_date"
      );
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result.rows));
    } else {
      // Send the web page
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(fs.readFileSync(path.join(__dirname, "index.html")));
    }
  } catch (error) {
    console.log(error.message);
    res.statusCode = 500;
    res.end("Something went wrong");
  }
});

server.listen(3000, () => {
  console.log("Server running at http://localhost:3000");
});