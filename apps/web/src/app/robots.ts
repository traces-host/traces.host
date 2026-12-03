import type { MetadataRoute } from "next";
import { publicAppUrl } from "@/server/app-url";

export default function robots(): MetadataRoute.Robots {
  const appUrl = publicAppUrl();
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [
          "/api/",
          "/drafts",
          "/dashboard",
          "/settings",
          "/admin",
          "/cli/",
          "/sign-in",
          "/sign-up",
        ],
      },
    ],
    host: appUrl,
  };
}
