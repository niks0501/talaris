import licence from "../../../desktop/public/lucide-license.txt?raw";

export const GET = () => new Response(licence, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
