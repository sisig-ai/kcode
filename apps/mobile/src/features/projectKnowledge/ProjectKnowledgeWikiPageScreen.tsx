import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { EmptyState } from "../../components/ui/EmptyState";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useProjectKnowledgeSummary } from "../../state/projectKnowledge";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { wikiMarkdownToReaderMarkdown, wikiPageSlugFromHref } from "./projectWiki";
import { useProjectKnowledgeAccess } from "./projectKnowledgeAccess";
import { ProjectKnowledgeUnavailable } from "./ProjectKnowledgeUnavailable";
import { useWikiIndex, useWikiPage } from "./useProjectWiki";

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
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-5 py-4"
          showsVerticalScrollIndicator={false}
        >
          <SelectableMarkdownText
            markdown={wikiMarkdownToReaderMarkdown(pageState.value.body, knownSlugs)}
            textStyle={styles.nativeTextStyle}
            onLinkPress={onLinkPress}
          />
        </ScrollView>
      )}
    </View>
  );
}
