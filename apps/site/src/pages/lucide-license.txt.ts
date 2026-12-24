// The icons come from the app, so their licence ships with the site too.
import licence from "../../../desktop/public/lucide-license.txt?raw";

export const GET = () => new Response(licence, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
