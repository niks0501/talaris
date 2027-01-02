export type MatchField = "title" | "folder" | "transcript";
export type SearchHitDto = { job_id: string, interview_id: string, display_name: string | null, folder_id: string | null, folder_name: string | null, score: number, snippet: string | null, snippet_terms: Array<string>, matched_field: MatchField, first_word: number | null, start_ms: number | null, duration_ms: number, };
export type SearchResultsDto = { total: number, hits: Array<SearchHitDto>, };
