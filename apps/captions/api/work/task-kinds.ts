/**
 * Every computer task kind (tasks.ts), loaded by the server's boot and by a computer's worker so both know the same kinds.
 * One import per module in api/work/tasks/; only this file and tasks.ts import them (prevention.test.ts).
 */
import "./tasks/caption-studio";
import "./tasks/clips";
import "./tasks/chatgpt-sfx";
import "./tasks/design-pages";
import "./tasks/enhance";
import "./tasks/export";
import "./tasks/frames";
import "./tasks/library-save";
import "./tasks/loudness";
import "./tasks/review";
import "./tasks/documentary";
import "./tasks/social-prints";
import "./tasks/range-preview";
