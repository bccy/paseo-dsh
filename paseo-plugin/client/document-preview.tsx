import {
  PluginFileDeletedError,
  useFileUrl,
  type PluginClientContext,
  type PluginFilePanelProps,
} from "@getpaseo/plugin/client";
import { DocumentFrame, Loading } from "@getpaseo/plugin/client/ui";
import { Platform, Text, View } from "react-native";
import { currentLocale } from "./locale";
import { useCurrentLocale } from "./use-locale";

export const DOCUMENT_PREVIEW_PANEL_ID = "document-preview";

/**
 * Extensions Paseo's host `DocumentFrame` renders reliably per platform:
 * - iOS: WKWebView's built-in QuickLook/Office renderer displays PDF, slides,
 *   and documents with full original layout from the cached `file://` URL.
 *   Spreadsheets (`xlsx`/`xls`/`numbers`) are intentionally excluded because
 *   Paseo's `DocumentFrame` sets `javaScriptEnabled={false}`, which leaves
 *   iOS WebKit spreadsheet previews blank.
 * - Web/Desktop: browser `<iframe>` renders PDF natively (`sandbox` omitted
 *   for `application/pdf`), while Office binaries cannot be previewed inline.
 * - Android: WebView does not render PDF/Office inline, so leave them on
 *   Paseo's built-in binary download pane.
 */
const IOS_DOCUMENT_EXTENSIONS = [
  "pdf",
  "pptx",
  "ppt",
  "key",
  "docx",
  "doc",
  "pages",
  "rtf",
] as const;

const WEB_DOCUMENT_EXTENSIONS = ["pdf"] as const;

export function documentPreviewExtensions(os: string = Platform.OS): readonly string[] {
  if (os === "ios") return IOS_DOCUMENT_EXTENSIONS;
  if (os === "web") return WEB_DOCUMENT_EXTENSIONS;
  return [];
}

function DocumentPreviewPanel({ file, theme }: PluginFilePanelProps) {
  const locale = useCurrentLocale();
  const isZh = locale === "zh-CN";
  const state = useFileUrl(file);

  if (state.status === "loading") {
    return <Loading />;
  }

  if (state.status === "error") {
    const deleted = state.error instanceof PluginFileDeletedError;
    const message = deleted
      ? isZh
        ? "文件已被删除"
        : "File was deleted"
      : state.error.message || (isZh ? "无法加载文档预览" : "Could not load document preview");
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 8,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600", textAlign: "center" }}>
          {file.name}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>
          {message}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
      <DocumentFrame url={state.url} testID="dsh-document-preview-frame" />
    </View>
  );
}

export function contributeDocumentPreview(client: PluginClientContext): () => void {
  if (
    typeof client.addFilePanel !== "function" ||
    typeof DocumentFrame !== "function" ||
    typeof useFileUrl !== "function"
  ) {
    return () => {};
  }
  const extensions = documentPreviewExtensions(Platform.OS);
  if (extensions.length === 0) return () => {};
  return client.addFilePanel({
    id: DOCUMENT_PREVIEW_PANEL_ID,
    title: currentLocale() === "zh-CN" ? "文档预览" : "Document Preview",
    icon: "FileText",
    files: { extensions: [...extensions] },
    minWidth: 420,
    Component: DocumentPreviewPanel,
  });
}
