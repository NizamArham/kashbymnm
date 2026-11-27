import { Router } from "express";
import { shopName } from "../lib/shopSettings";

// What the sign-in page may show before anyone has signed in: only the shop's name. Everything else about the shop needs a login.
export const brandingRouter = Router();

brandingRouter.get("/", (_req, res) => {
  res.json({ shop_name: shopName() });
});
