import type {
  WikiCitation,
  WikiQuoteState,
  WikiSourceKind,
  WikiSourceOrigin,
} from "@kcode/contracts";
import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View, type LayoutChangeEvent, type ScrollViewInstance } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { cn } from "../../lib/cn";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { relativeTime } from "../../lib/time";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useProjectKnowledgeSummary } from "../../state/projectKnowledge";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  wikiCitationMarkerFromHref,
  wikiCitationNumbers,
  wikiMarkdownToReaderMarkdown,
  wikiOrderedCitations,
  wikiPageSlugFromHref,
} from "./projectWiki";
import { useProjectKnowledgeAccess } from "./projectKnowledgeAccess";
import { ProjectKnowledgeUnavailable } from "./ProjectKnowledgeUnavailable";
import { useWikiIndex, useWikiPage } from "./useProjectWiki";

const SOURCE_KIND_LABELS: Record<WikiSourceKind, string | Msg> = {
  memory: msg("Memory"),
  artifact: msg("Artifact"),
  report: msg("Report"),
  kanban: msg("Kanban card"),
};

const SOURCE_ORIGIN_LABELS: Record<WikiSourceOrigin, string | Msg> = {
  owner: msg("Owner"),
  coordinator: msg("Coordinator"),
  member: msg("Member"),
  external: msg("External"),
};

const QUOTE_STATE_LABELS: Partial<Record<WikiQuoteState, string | Msg>> = {
  source_changed: msg("Source changed since compile"),
  source_gone: msg("Source removed"),
};

const REPORT_SOURCE_LABEL = msg("Thread report");

export function ProjectKnowledgeWikiPageScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: string;
  readonly projectId: string;
  readonly slug: string;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const projectId = ProjectId.make(route.params.projectId);
  const slug = route.params.slug;
  const access = useProjectKnowledgeAccess(environmentId, projectId);
  const goBack = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    navigation.navigate("ProjectKnowledge", {
      environmentId: String(environmentId),
      projectId: String(projectId),
    });
  };

  if (access.status !== "ready") {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt`Wiki`} onBack={goBack} />
        <ProjectKnowledgeUnavailable access={access} />
      </View>
    );
  }
  return (
    <WikiPageContent
      environmentId={environmentId}
      projectId={projectId}
      slug={slug}
      onBack={goBack}
    />
  );
}

function WikiPageContent(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly slug: string;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const styles = useMarkdownPreviewStyles();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const sourcesOffset = useRef(0);
  const citationOffsets = useRef(new Map<string, number>());
  const [highlightedCitation, setHighlightedCitation] = useState<string | null>(null);
  const { environmentId, projectId, slug, onBack } = props;
  const summary = useProjectKnowledgeSummary(environmentId, projectId);
  const pageState = useWikiPage(environmentId, projectId, slug, summary.revision);
  const indexState = useWikiIndex(environmentId, projectId, summary.revision);
  const knownSlugs =
    indexState.status === "ready"
      ? new Set(indexState.value.pages.map((page) => page.slug))
      : new Set([slug]);

  const openSlug = (next: string) => {
    if (next === slug) return;
    navigation.dispatch(
      StackActions.push("ProjectKnowledgeWikiPage", {
        environmentId: String(environmentId),
        projectId: String(projectId),
        slug: next,
      }),
    );
  };
  const onLinkPress = (href: string) => {
    const target = wikiPageSlugFromHref(href);
    if (target !== null) {
      openSlug(target);
      return;
    }
    const citation = wikiCitationMarkerFromHref(href);
    if (citation !== null) {
      const rowOffset = citationOffsets.current.get(citation);
      if (rowOffset !== undefined) {
        scrollRef.current?.scrollTo({
          y: Math.max(sourcesOffset.current + rowOffset - 16, 0),
          animated: true,
        });
      }
      setHighlightedCitation(citation);
      return;
    }
    if (!href.startsWith("#")) void tryOpenWebLink(href, "markdown-link");
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={pageState.status === "ready" ? pageState.value.title : gt`Wiki`}
        onBack={onBack}
      />
      {pageState.status === "loading" ||
      (pageState.status === "ready" && indexState.status === "loading") ? (
        <View className="flex-1 items-center justify-center">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
        </View>
      ) : pageState.status === "error" ? (
        <EmptyState
          variant="plain"
          title={gt`This page is not available.`}
          detail={gt`The page may have been renamed or removed.`}
          actionLabel={gt`Back to the wiki`}
          onAction={onBack}
        />
      ) : (
        <ScrollView
          ref={scrollRef}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-5 py-4"
          showsVerticalScrollIndicator={false}
        >
          <SelectableMarkdownText
            markdown={wikiMarkdownToReaderMarkdown(pageState.value.body, knownSlugs)}
            textStyle={styles.nativeTextStyle}
            onLinkPress={onLinkPress}
          />
          <SourcesList
            page={pageState.value}
            highlightedCitation={highlightedCitation}
            onSourcesLayout={(event) => {
              sourcesOffset.current = event.nativeEvent.layout.y;
            }}
            onCitationLayout={(marker, event) => {
              citationOffsets.current.set(marker, event.nativeEvent.layout.y);
            }}
          />
        </ScrollView>
      )}
    </View>
  );
}

function SourcesList(props: {
  readonly page: {
    readonly body: string;
    readonly citations: ReadonlyArray<WikiCitation>;
  };
  readonly highlightedCitation: string | null;
  readonly onSourcesLayout: (event: LayoutChangeEvent) => void;
  readonly onCitationLayout: (marker: string, event: LayoutChangeEvent) => void;
}) {
  const m = useMessages();
  const numbers = wikiCitationNumbers(props.page.body);
  const citations = wikiOrderedCitations(props.page.body, props.page.citations);
  return (
    <View className="mt-6 gap-2" onLayout={props.onSourcesLayout}>
      <Text className="px-1 text-xs font-kcode-medium uppercase text-foreground-muted">
        <T>Sources</T>
      </Text>
      {citations.length === 0 ? (
        <Text className="px-1 text-sm text-foreground-muted">
          <T>No citations yet.</T>
        </Text>
      ) : (
        citations.map((citation) => {
          const quoteState = QUOTE_STATE_LABELS[citation.quoteState];
          const ref =
            citation.sourceKind === "report"
              ? m(REPORT_SOURCE_LABEL)
              : citation.sourceKind === "artifact" && citation.unit !== null
                ? `${citation.sourceRef} · ${citation.unit}`
                : citation.sourceRef;
          return (
            <View
              key={citation.claimId}
              onLayout={(event) => props.onCitationLayout(citation.marker, event)}
              className={cn(
                "gap-1.5 rounded-2xl border p-3",
                props.highlightedCitation === citation.marker
                  ? "border-primary bg-subtle"
                  : "border-border-subtle bg-grouped-card",
              )}
            >
              <View className="flex-row flex-wrap items-center gap-1.5">
                <View className="size-5 items-center justify-center rounded-full bg-subtle">
                  <Text className="text-2xs font-kcode-medium text-foreground-muted">
                    {numbers.get(citation.marker) ?? 1}
                  </Text>
                </View>
                <Text className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted">
                  {m(SOURCE_KIND_LABELS[citation.sourceKind])}
                </Text>
                <Text className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted">
                  {m(SOURCE_ORIGIN_LABELS[citation.sourceOrigin])}
                </Text>
                {quoteState === undefined ? null : (
                  <Text className="rounded-full bg-warning px-2 py-0.5 text-2xs text-warning-foreground">
                    {m(quoteState)}
                  </Text>
                )}
              </View>
              <Text className="border-l-2 border-border-subtle pl-2 text-xs italic text-foreground">
                {citation.quote}
              </Text>
              <Text className="text-xs text-foreground-muted">{ref}</Text>
              <Text className="text-xs text-foreground-muted opacity-70">
                {relativeTime(citation.sourceAt, undefined, m)}
              </Text>
            </View>
          );
        })
      )}
    </View>
  );
}
