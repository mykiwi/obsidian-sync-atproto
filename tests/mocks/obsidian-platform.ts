/**
 * The system under the app. A test changes the properties that it needs.
 */
export const Platform = {
  isDesktop: true,
  isDesktopApp: true,
  isMobile: false,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
  isPhone: false,
  isTablet: false,
  isMacOS: false,
  isWin: false,
  isLinux: true,
  isSafari: false,
  resourcePathPrefix: "app://local/",
};

/**
 * The systems that a test can simulate.
 */
export type SystemName = "linux" | "macos" | "windows" | "ios" | "android";

/**
 * Pretend that the app runs on a system.
 *
 * @param system The system to simulate.
 */
export function pretendSystem(system: SystemName): void {
  const mobile = system === "ios" || system === "android";
  Object.assign(Platform, {
    isDesktop: !mobile,
    isDesktopApp: !mobile,
    isMobile: mobile,
    isMobileApp: mobile,
    isPhone: mobile,
    isIosApp: system === "ios",
    isAndroidApp: system === "android",
    // The web view of an iPhone also says that it is on a Mac.
    isMacOS: system === "macos" || system === "ios",
    isWin: system === "windows",
    isLinux: system === "linux",
  });
}
