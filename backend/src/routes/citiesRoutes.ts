import { Router, Request, Response } from "express";

const router = Router();

// In-memory cache: populated on first request, refreshed every 24h
let cachedCities: string[] = [];
let cacheExpiry = 0;

// Cities known to be missing from countriesnow dataset — added manually
const EXTRA_INDIA_CITIES = [
  "Ratlam", "Mandsaur", "Neemuch", "Shajapur", "Dewas", "Ujjain",
  "Khargone", "Barwani", "Dhar", "Jhabua", "Alirajpur", "Badwani",
  "Rajgarh", "Sehore", "Vidisha", "Raisen", "Harda", "Hoshangabad",
  "Betul", "Chhindwara", "Seoni", "Mandla", "Dindori", "Balaghat",
  "Narsinghpur", "Jabalpur", "Katni", "Umaria", "Shahdol", "Anuppur",
  "Sidhi", "Singrauli", "Rewa", "Satna", "Panna", "Damoh", "Sagar",
  "Chhatarpur", "Tikamgarh", "Datia", "Shivpuri", "Guna", "Ashoknagar",
  "Morena", "Bhind", "Gwalior", "Sheopur", "Agar Malwa",
];

async function fetchIndianCities(): Promise<string[]> {
  const res = await fetch("https://countriesnow.space/api/v1/countries/cities", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ country: "India" }),
  });
  const json = (await res.json()) as { data?: string[] };
  return Array.isArray(json.data) ? json.data : [];
}

async function getCities(): Promise<string[]> {
  const now = Date.now();
  if (cachedCities.length > 0 && now < cacheExpiry) return cachedCities;

  try {
    const apiCities = await fetchIndianCities();
    // Merge API cities with extras, deduplicate, sort
    const merged = Array.from(
      new Set([...apiCities, ...EXTRA_INDIA_CITIES].map((c) => c.trim()).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));
    cachedCities = merged;
    cacheExpiry = now + 24 * 60 * 60 * 1000; // 24 hours
  } catch {
    // On failure, return extras so there's always something
    if (cachedCities.length === 0) cachedCities = [...EXTRA_INDIA_CITIES].sort();
  }

  return cachedCities;
}

// GET /api/cities
router.get("/", async (_req: Request, res: Response) => {
  try {
    const cities = await getCities();
    res.json({ success: true, data: cities });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e.message });
  }
});

export default router;
