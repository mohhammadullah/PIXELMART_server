import type { Db } from "mongodb";

import { logger } from "./logger.js";
import type { CategoryDoc } from "../types/product.js";

const DEFAULT_CATEGORIES: Array<{
  slug: string;
  name: string;
  description: string;
  sortOrder: number;
}> = [
  {
    slug: "ui-kits",
    name: "UI Kits",
    description: "Component libraries, design systems, and interface kits for web and mobile.",
    sortOrder: 1,
  },
  {
    slug: "templates",
    name: "Templates",
    description: "Production-ready starter templates for Next.js, Framer, Webflow, and docs.",
    sortOrder: 2,
  },
  {
    slug: "icons-illustrations",
    name: "Icons & Illustrations",
    description: "Crisp vector icon sets, editorial spot art, and geometric asset packs.",
    sortOrder: 3,
  },
  {
    slug: "fonts-type",
    name: "Fonts & Type",
    description: "Display serifs, workhorse sans families, and monospace typefaces.",
    sortOrder: 4,
  },
  {
    slug: "developer-tools",
    name: "Developer Tools",
    description: "CLI utilities, starter boilerplates, shaders, and workflow plugins.",
    sortOrder: 5,
  },
  {
    slug: "ebooks-guides",
    name: "E-books & Guides",
    description: "Technical handbooks, design manuals, and practical craft field notes.",
    sortOrder: 6,
  },
];

/** Idempotent taxonomy initialization. Never overwrites existing categories or seeds products. */
export async function ensureDefaultCategories(db: Db): Promise<void> {
  const now = new Date();
  const collection = db.collection<CategoryDoc>("categories");

  await Promise.all(
    DEFAULT_CATEGORIES.map((category) =>
      collection.updateOne(
        { slug: category.slug },
        {
          $setOnInsert: {
            slug: category.slug,
            name: category.name,
            description: category.description,
            sortOrder: category.sortOrder,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      ),
    ),
  );

  logger.info("default categories ensured", { count: DEFAULT_CATEGORIES.length });
}
