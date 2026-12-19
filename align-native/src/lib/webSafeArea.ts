import { Platform } from 'react-native';
import { useEffect, useState } from 'react';

/**
 * Measures the real CSS env() safe-area insets on web, where
 * react-native-safe-area-context often returns 0 (especially for standalone iOS PWAs).
 * Re-measures on resize and orientationchange so the values stay correct when the
 * viewport (and safe areas) change.
 * Returns { top, bottom, left, right } in pixels.
 */
export function useWebSafeAreaInsets(): { top: number; bottom: number; left: number; right: number } {
  const [insets, setInsets] = useState({ top: 0, bottom: 0, left: 0, right: 0 });
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const probe = (edge: 'top' | 'bottom' | 'left' | 'right'): number => {
      const el = document.createElement('div');
      el.style.cssText = `position:fixed;${edge}:0;height:env(safe-area-inset-${edge},0px);width:env(safe-area-inset-${edge},0px);pointer-events:none;visibility:hidden;`;
      document.body.appendChild(el);
      const r = el.getBoundingClientRect();
      document.body.removeChild(el);
      return edge === 'left' || edge === 'right' ? r.width : r.height;
    };
    const measure = () => {
      setInsets({
        top: probe('top'),
        bottom: probe('bottom'),
        left: probe('left'),
        right: probe('right'),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, []);
  return insets;
}