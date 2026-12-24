import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const docs = defineCollection({
  loader: glob({ pattern: "*.md", base: "./src/content/docs" }),
  schema: z.object({
    title: z.string(),
    group: z.enum(["Begin", "Interview", "Text", "Check", "Use", "Help"]),
    order: z.number(),
    lead: z.string(),
  }),
});

export const collections = { docs };
