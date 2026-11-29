import type { SearchResponse } from "@traces-host/api-contract";
import { toTraceCard } from "../mappers.js";
import type { SearchResult } from "./service.js";

export function toSearchResponse(r: SearchResult): SearchResponse {
  return { items: r.items.map(toTraceCard), nextCursor: r.nextCursor, total: r.total };
}
