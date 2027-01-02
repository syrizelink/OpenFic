import clsx from "clsx";
import { RadioGroup } from "radix-ui";
import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ComponentPropsWithoutRef,
} from "react";

import "./segmented-control.css";

export type SegmentedControlSize = "1" | "2" | "3";

export interface SegmentedControlRootProps extends Omit<
  ComponentPropsWithoutRef<typeof RadioGroup.Root>,
  "asChild" | "orientation"
> {
  size?: SegmentedControlSize;
}

export type SegmentedControlItemProps = Omit<
  ComponentPropsWithoutRef<typeof RadioGroup.Item>,
  "asChild"
>;

export const SegmentedControlRoot = forwardRef<HTMLDivElement, SegmentedControlRootProps>(
  function SegmentedControlRoot({ children, className, size = "2", ...props }, ref) {
    const rootRef = useRef<HTMLDivElement>(null);
    const indicatorRef = useRef<HTMLSpanElement>(null);
    useImperativeHandle(ref, () => rootRef.current!, []);

    useLayoutEffect(() => {
      const root = rootRef.current;
      const indicator = indicatorRef.current;
      if (!root || !indicator) return;
      let isInitialFrame = true;

      const updateIndicator = () => {
        const active = root.querySelector<HTMLElement>('[role="radio"][data-state="checked"]');
        if (!active || !active.offsetWidth) {
          delete root.dataset.segmentedReady;
          return;
        }
        indicator.style.width = `${active.offsetWidth}px`;
        indicator.style.transform = `translateX(${active.offsetLeft}px)`;
        if (!isInitialFrame) root.dataset.segmentedReady = "true";
      };

      const resizeObserver = new ResizeObserver(updateIndicator);
      const observeItems = () => {
        resizeObserver.disconnect();
        resizeObserver.observe(root);
        root
          .querySelectorAll<HTMLElement>('[role="radio"]')
          .forEach((item) => resizeObserver.observe(item));
        updateIndicator();
      };

      const mutationObserver = new MutationObserver(observeItems);
      mutationObserver.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-state"],
      });

      observeItems();
      const frame = requestAnimationFrame(() => {
        isInitialFrame = false;
        updateIndicator();
      });

      return () => {
        cancelAnimationFrame(frame);
        mutationObserver.disconnect();
        resizeObserver.disconnect();
      };
    }, []);

    return (
      <RadioGroup.Root
        {...props}
        ref={rootRef}
        orientation="horizontal"
        data-slot="segmented-control"
        data-size={size}
        className={clsx("segmented-control", className)}
      >
        <span
          ref={indicatorRef}
          data-slot="segmented-control-indicator"
          className="segmented-control-indicator"
          aria-hidden="true"
        />
        {children}
      </RadioGroup.Root>
    );
  },
);

export const SegmentedControlItem = forwardRef<HTMLButtonElement, SegmentedControlItemProps>(
  function SegmentedControlItem({ className, ...props }, ref) {
    return (
      <RadioGroup.Item
        {...props}
        ref={ref}
        data-slot="segmented-control-item"
        className={clsx("segmented-control-item", className)}
      />
    );
  },
);
