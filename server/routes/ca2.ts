// CA 2.0 page (/ca2-vision) — see lib/ca2.ts.
//
//   GET /api/ca2/overview    public: activity groups, event → group map,
//                            numbers strip, photo highlights
//   GET /api/ca2/interests   signed in: my activity groups
//   PUT /api/ca2/interests   signed in: { activities: [...] }

import { Router } from "express";
import { requireUser, type AuthedRequest } from "../middleware/requireUser.js";
import { sameOrigin } from "../middleware/sameOrigin.js";
import { handleApiError } from "../lib/apiError.js";
import { ca2Overview, getInterests, setInterests } from "../lib/ca2.js";

export const ca2Router = Router();

ca2Router.get("/overview", async (req, res, next) => {
  try {
    const loggedIn = !!req.cookies?.session;
    res.set("cache-control", "private, max-age=60");
    res.json(await ca2Overview(loggedIn));
  } catch (err) { handleApiError(err, res, next); }
});

ca2Router.get("/interests", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    res.set("cache-control", "no-store");
    res.json({ activities: await getInterests(req.user!.id) });
  } catch (err) { handleApiError(err, res, next); }
});

ca2Router.put("/interests", sameOrigin, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    res.json({ activities: await setInterests(req.user!.id, req.body?.activities) });
  } catch (err) { handleApiError(err, res, next); }
});
