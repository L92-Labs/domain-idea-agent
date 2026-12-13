import { redirect } from "next/navigation";

/**
 * /brand — legacy path. The studio moved to /brand-studio (Oct 2026 landing
 * split); old links land here and forward. No metadata: the redirect is
 * permanent from the user's point of view.
 */
export default function BrandRedirect() {
  redirect("/brand-studio");
}
