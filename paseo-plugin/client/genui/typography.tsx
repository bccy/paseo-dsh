import { TextInput as PaseoTextInput } from "@getpaseo/plugin/client/ui";
import React, { createContext, useContext } from "react";
import {
  StyleSheet,
  Text as RNText,
  type StyleProp,
  type TextProps,
  type TextStyle,
} from "react-native";
import {
  DEFAULT_GENUI_TYPOGRAPHY,
  scaleGenUiFontSize,
  scaleGenUiLineHeight,
  type GenUiTypography,
} from "./theme";

export const TypographyContext = createContext<GenUiTypography>(DEFAULT_GENUI_TYPOGRAPHY);
export const TypographyProvider = TypographyContext.Provider;

const InMonoContext = createContext(false);

export function useGenUiTypography(): GenUiTypography {
  return useContext(TypographyContext);
}

function flattenTextStyle<T extends TextStyle>(style: StyleProp<T>): TextStyle | undefined {
  if (typeof StyleSheet?.flatten === "function") {
    return StyleSheet.flatten(style);
  }
  if (!style) return undefined;
  if (Array.isArray(style)) {
    const merged: TextStyle = {};
    let hasAny = false;
    for (const item of style) {
      const part = flattenTextStyle(item as StyleProp<T>);
      if (part) {
        Object.assign(merged, part);
        hasAny = true;
      }
    }
    return hasAny ? merged : undefined;
  }
  return typeof style === "object" ? (style as TextStyle) : undefined;
}

function resolveScaledStyle<T extends TextStyle>(
  style: StyleProp<T>,
  typography: GenUiTypography,
  inMono: boolean,
): { style: StyleProp<T>; isMono: boolean } {
  const flat = flattenTextStyle(style);
  const hasFontFamily = typeof flat?.fontFamily === "string" && flat.fontFamily.length > 0;
  const isMono = hasFontFamily && flat.fontFamily === "monospace";
  const hasFontSize =
    typeof flat?.fontSize === "number" && Number.isFinite(flat.fontSize) && flat.fontSize > 0;

  if (!hasFontSize) {
    return { style, isMono };
  }

  const scale = isMono || (inMono && !hasFontFamily) ? typography.codeScale : typography.uiScale;
  if (scale === 1) {
    return { style, isMono };
  }

  const fontSize = scaleGenUiFontSize(flat.fontSize!, scale);
  const override: TextStyle = { fontSize };
  if (typeof flat.lineHeight === "number" && Number.isFinite(flat.lineHeight) && flat.lineHeight > 0) {
    override.lineHeight = scaleGenUiLineHeight(flat.lineHeight, scale, fontSize);
  }

  return { style: [style, override] as StyleProp<T>, isMono };
}

/**
 * Drop-in React Native Text replacement for GenUI surfaces that follows
 * Paseo's host Interface / Code font size settings via `TypographyContext`.
 * Plain function component (no forwardRef/memo) for full Hermes & test-stub safety.
 */
export function Text({ style, children, ...rest }: TextProps) {
  const typography = useGenUiTypography();
  const inMono = useContext(InMonoContext);
  const resolved = resolveScaledStyle(style, typography, inMono);
  const content = resolved.isMono ? (
    <InMonoContext.Provider value={true}>{children}</InMonoContext.Provider>
  ) : (
    children
  );
  return (
    <RNText {...rest} style={resolved.style}>
      {content}
    </RNText>
  );
}

type PaseoTextInputProps = React.ComponentProps<typeof PaseoTextInput>;

export function TextInput({ style, ...rest }: PaseoTextInputProps) {
  const typography = useGenUiTypography();
  const resolved = resolveScaledStyle(style, typography, false);
  return <PaseoTextInput {...rest} style={resolved.style} />;
}
