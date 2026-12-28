import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { Calendar } from "../src/pages/social/Calendar";
import "../src/index.css";

const profile = { key: "ig", handle: "tinyacrobatics", platform: "instagram", here: true, publishingPermission: "granted" };
const video = { itemId: "i", versionId: "v", title: "Rolls", label: "Morning cut", caption: "Roll", libraryId: "lib", pieceId: "p", winner: 0 };
const post = { ...video, ...profile, id: "trial", account: "ig", trial: "manual", state: "failed", at: Date.now() };
const home = { accounts: [profile], videos: [video], posts: [post], rules: [] };

createRoot(document.getElementById("root")).render(
  <MemoryRouter>
    <Calendar home={home} account="" editable refresh={() => {}} />
  </MemoryRouter>,
);
