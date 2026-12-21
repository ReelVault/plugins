import { definePluginElement, mountShadow } from "@reelvault/sdk/ui";
import { createRoot } from "react-dom/client";

import { CollectionGapsPage } from "./page";

import css from "./styles.css?inline";

definePluginElement("rv-collection-gaps-page", (element, host) => {
	const root = createRoot(mountShadow(element, css));
	root.render(<CollectionGapsPage host={host} />);
	return () => root.unmount();
});
