import { Platform } from 'react-native';
import { useEffect, useRef, useState } from 'react';

/**
 * Measures the real CSS env() safe-area insets on web, where
 * react-native-safe-area-context often returns 0 (especially for standalone iOS PWAs).
 * Measures on mount and on orientationchange (debounced 100 ms so iOS finishes
 * updating env() after rotation). resize is deliberately NOT handled: opening the
 * keyboard on iOS Safari fires resize and temporarily drops env(safe-area-inset-bottom)
 * to 0, which collapses/jumps the bottom tab bar.
 * Only re-renders when an inset actually changed.
 * Returns { top, bottom, left, right } in pixels.
 */
export function useWebSafeAreaInsets(): { top: number; bottom: number; left: number; right: number } {
  const [insets, setInsets] = useState({ top: 0, bottom: 0, left: 0, right: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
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
      const next = {
        top: probe('top'),
        bottom: probe('bottom'),
        left: probe('left'),
        right: probe('right'),
      };
      const prev = insets;
      if (prev.top === next.top && prev.bottom === next.bottom && prev.left === next.left && prev.right === next.right) return;
      setInsets(next);
    };
    measure();
    const onOrientationChange = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(measure, 100);
    };
    window.addEventListener('orientationchange', onOrientationChange);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      window.removeEventListener('orientationchange', onOrientationChange);
    };
  }, []);
  return insets;
}