import { EnvironmentId, SuiteId, type SuiteArtifact } from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { EmptyState } from "../../components/ui/EmptyState";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

type ArtifactLoad =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly artifact: SuiteArtifact };

export function SuiteArtifactScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: string;
  readonly suiteId: string;
  readonly name: string;
}>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const styles = useMarkdownPreviewStyles();
  const readArtifact = useAtomCommand(suiteCommands.readSuiteArtifact, { reportFailure: false });
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const suiteId = SuiteId.make(route.params.suiteId);
  const name = route.params.name;
  const [loaded, setLoaded] = useState<ArtifactLoad>({ status: "loading" });

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the open artifact from the server
  useEffect(() => {
    let cancelled = false;
    void readArtifact({ environmentId, input: { suiteId, name } }).then((result) => {
      if (cancelled) return;
      setLoaded(
        result._tag === "Success"
          ? { status: "ready", artifact: result.value }
          : {
              status: "error",
              message:
                thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                gt`I couldn't load that artifact.`,
            },
      );
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- re-reads only when the artifact changes
  }, [environmentId, m, name, suiteId]);

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={name}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {loaded.status === "loading" ? (
        <View className="flex-1 items-center justify-center">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
        </View>
      ) : loaded.status === "error" ? (
        <EmptyState
          title={gt`Couldn't load that artifact`}
          detail={loaded.message}
          variant="plain"
        />
      ) : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-5 py-4"
          showsVerticalScrollIndicator={false}
        >
          <SelectableMarkdownText
            markdown={loaded.artifact.content}
            textStyle={styles.nativeTextStyle}
          />
        </ScrollView>
      )}
    </View>
  );
}
