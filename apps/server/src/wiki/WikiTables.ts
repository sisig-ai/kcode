export interface WikiTables {
  readonly pages: string;
  readonly revisions: string;
  readonly claims: string;
  readonly sourceState: string;
  readonly runs: string;
  readonly scopeColumn: string;
}

export const SUITE_WIKI_TABLES: WikiTables = {
  pages: "wiki_pages",
  revisions: "wiki_page_revisions",
  claims: "wiki_claims",
  sourceState: "wiki_source_state",
  runs: "wiki_runs",
  scopeColumn: "suite_id",
};

export const PROJECT_WIKI_TABLES: WikiTables = {
  pages: "project_wiki_pages",
  revisions: "project_wiki_page_revisions",
  claims: "project_wiki_claims",
  sourceState: "project_wiki_source_state",
  runs: "project_wiki_runs",
  scopeColumn: "project_id",
};

export interface WikiScope {
  readonly tables: WikiTables;
  readonly id: string;
}

export const suiteWikiScope = (suiteId: string): WikiScope => ({
  tables: SUITE_WIKI_TABLES,
  id: suiteId,
});

export const projectWikiScope = (projectId: string): WikiScope => ({
  tables: PROJECT_WIKI_TABLES,
  id: projectId,
});
