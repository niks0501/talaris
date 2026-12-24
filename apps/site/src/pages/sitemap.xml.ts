import { docsInOrder } from "../docs";
import { href } from "../settings";

// Every page with an address of its own. /docs/ only leads on to the first page, so it is left out.
export const GET = async ({ site }: { site: URL }) => {
  const paths = ["", "get/", "privacy/", "support/", ...(await docsInOrder()).map((page) => `docs/${page.id}/`)];
  const urls = paths.map((path) => `  <url><loc>${new URL(href(path), site).href}</loc></url>`).join("\n");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
    { headers: { "Content-Type": "application/xml; charset=utf-8" } },
  );
};
