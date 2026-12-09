import type { NextRequest } from "next/server";
import { readJson } from "../request";
import { invalidField } from "./requisite-rules";

export async function readRequisiteInput<T>(request: NextRequest): Promise<T> {
  const input = await readJson<unknown>(request, 128 * 1024);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    invalidField("VALIDATION_ERROR", "body", "Enter a JSON object.");
  }
  return input as T;
}
