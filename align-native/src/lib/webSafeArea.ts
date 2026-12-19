import { Platform } from 'react-native';
import { useEffect, useState } from 'react';

/**
 * Measures the real CSS env() safe-area insets on web, where
 * react-native-safe-area-context often returns 0 (especially for standalone iOS PWAs).
 * Returns { top, bottom, left, right } in pixels.
 */
export function useWebSafeAreaInsets(): { top: number; bottom: number; left: number; right: number } {
  const [insets, setInsets] = useState({ top: 0, bottom: 0, left: 0, right: 0 });
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const measure = (edge: 'top' | 'bottom' | 'left' | 'right'): number => {
      const el = document.createElement('div');
      el.style.cssText = `position:fixed;${edge}:0;height:env(safe-area-inset-${edge},0px);width:env(safe-area-inset-${edge},0px);pointer-events:none;visibility:hidden;`;
      document.body.appendChild(el);
      const h = el.getBoundingClientRect();
      document.body.removeChild(el);
      return edge === 'left' || edge === 'right' ? h.width : h.height;
    };
    setInsets({
      top: measure('top'),
      bottom: measure('bottom'),
      left: measure('left'),
      right: measure('right'),
    });
  }, []);
  return insets;
}