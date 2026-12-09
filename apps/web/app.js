const themeDetails = {
  fashion: {
    title: "Fashion",
    description: "An editorial storefront direction with strong campaign moments, collection storytelling and room for product discovery."
  },
  cosmetics: {
    title: "Cosmetics",
    description: "A soft, considered experience for beauty and care brands, with a calm visual rhythm and product-led storytelling."
  },
  electronics: {
    title: "Electronics",
    description: "A precise, modern direction designed to make devices, specifications and product comparisons easy to explore."
  },
  restaurant: {
    title: "Restaurant",
    description: "A warm, appetite-first concept for menus, signature dishes, restaurant stories and customer enquiries."
  },
  grocery: {
    title: "Grocery",
    description: "A bright, practical shopping direction for everyday essentials, categories and repeat purchases."
  },
  jewellery: {
    title: "Jewellery",
    description: "A refined, timeless visual direction for collections, craftsmanship and considered product presentation."
  },
  footwear: {
    title: "Footwear",
    description: "An energetic, confident concept for footwear collections, new drops, sizes and product discovery."
  },
  home: {
    title: "Home & Decor",
    description: "A calm, tactile storefront direction for curated objects, room inspiration and thoughtful home essentials."
  },
  perfume: {
    title: "Perfume",
    description: "An atmospheric, minimal concept for scent collections, fragrance stories and signature product details."
  },
  general: {
    title: "General Store",
    description: "A flexible, friendly storefront direction for a broad catalog, everyday finds and easy category browsing."
  }
};

const menuToggle = document.querySelector(".menu-toggle");
const primaryNav = document.querySelector("#primary-nav");

if (menuToggle && primaryNav) {
  menuToggle.addEventListener("click", () => {
    const expanded = menuToggle.getAttribute("aria-expanded") === "true";
    menuToggle.setAttribute("aria-expanded", String(!expanded));
    menuToggle.setAttribute("aria-label", expanded ? "Open navigation" : "Close navigation");
    primaryNav.classList.toggle("is-open", !expanded);
  });

  primaryNav.querySelectorAll("a").forEach((link) => {
    link.addEventListener("click", () => {
      menuToggle.setAttribute("aria-expanded", "false");
      menuToggle.setAttribute("aria-label", "Open navigation");
      primaryNav.classList.remove("is-open");
    });
  });
}

const themeCards = [...document.querySelectorAll(".theme-card")];

// Link every business category to its interactive sample storefront.
themeCards.forEach((card) => {
  const info = card.querySelector(".theme-card-info");
  if (!info || !card.dataset.theme) return;
  const link = document.createElement("a");
  link.className = "theme-demo-link";
  link.href = "./store-preview.html?theme=" + encodeURIComponent(card.dataset.theme);
  link.textContent = "OPEN INTERACTIVE DEMO ↗";
  info.append(link);
});
const filterButtons = [...document.querySelectorAll(".filter-button")];

filterButtons.forEach((button) => {
  button.addEventListener("click", () => {
    const selectedFilter = button.dataset.filter;

    filterButtons.forEach((filter) => {
      const active = filter === button;
      filter.classList.toggle("is-active", active);
      filter.setAttribute("aria-pressed", String(active));
    });

    themeCards.forEach((card) => {
      const matches = selectedFilter === "all" || card.dataset.category === selectedFilter;
      card.hidden = !matches;
    });
  });
});

const dialog = document.querySelector("#theme-dialog");
const dialogTitle = document.querySelector("#dialog-title");
const dialogPreview = document.querySelector("#dialog-preview");
const dialogDescription = document.querySelector("#dialog-description");
const dialogClose = document.querySelector(".dialog-close");

function openThemePreview(themeKey, sourceButton) {
  const details = themeDetails[themeKey];
  if (!details || !dialog || !dialogPreview) return;

  dialogTitle.textContent = details.title;
  dialogDescription.textContent = details.description;
  dialogPreview.replaceChildren();

  const preview = sourceButton.cloneNode(true);
  preview.removeAttribute("aria-label");
  preview.removeAttribute("data-preview");
  preview.tabIndex = -1;
  preview.setAttribute("aria-hidden", "true");
  dialogPreview.append(preview);

  if (typeof dialog.showModal === "function") {
    dialog.showModal();
    document.body.classList.add("dialog-open");
  } else {
    // Fallback for older browsers: keep the preview visible in normal document flow.
    dialog.setAttribute("open", "");
  }
}

document.querySelectorAll("[data-preview]").forEach((button) => {
  button.addEventListener("click", () => openThemePreview(button.dataset.preview, button));
});

function closeThemePreview() {
  if (dialog?.open && typeof dialog.close === "function") dialog.close();
  document.body.classList.remove("dialog-open");
}

dialogClose?.addEventListener("click", closeThemePreview);
dialog?.addEventListener("click", (event) => {
  if (event.target === dialog) closeThemePreview();
});
dialog?.addEventListener("close", () => {
  document.body.classList.remove("dialog-open");
  dialogPreview?.replaceChildren();
});

const year = document.querySelector("#current-year");
if (year) year.textContent = String(new Date().getFullYear());
