import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { TabBarHeight, tabBarBottomPadding } from '@/constants/theme';
import { useAndroidKeyboardHeight } from './use-keyboard-height';

/**
 * Space under the last button of a bottom sheet: clears Android's navigation bar (48 with three buttons, 24 with
 * gestures) or the iPhone home indicator. While the keyboard is up it covers those, so a small gap is enough.
 */
export function useSheetBottom() {
  const { bottom } = useSafeAreaInsets();
  return useAndroidKeyboardHeight() > 0 ? 16 : Math.max(bottom + 16, 32);
}

/** Height the tab bar takes at the bottom of the screen, navigation bar included: for things that float above it. */
export function useTabBarSpace() {
  return TabBarHeight + tabBarBottomPadding(useSafeAreaInsets().bottom);
}
