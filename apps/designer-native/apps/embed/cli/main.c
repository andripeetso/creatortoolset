/*
 * ct-designer: the Designer's engine from a shell, for scripts and for the assistant. It is the app's own Designer
 * library (Contents/Frameworks/libdesigner_embed.dylib, or the one CT_DESIGNER_DYLIB names) asked for its command
 * line, so the app ships the engine once. Built by apps/mac/scripts/build-app.sh into Contents/Helpers.
 */
#include <dlfcn.h>
#include <libgen.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
    char found[PATH_MAX], library[PATH_MAX];
    const char *own = getenv("CT_DESIGNER_DYLIB");
    if (!own || !*own) {
        char self[PATH_MAX];
        uint32_t size = sizeof self;
        /* through links: the program may be reached by a link in a folder on the PATH */
        if (_NSGetExecutablePath(self, &size) != 0 || !realpath(self, found)) {
            fprintf(stderr, "error: ct-designer could not find itself\n");
            return 1;
        }
        snprintf(library, sizeof library, "%s/../Frameworks/libdesigner_embed.dylib", dirname(found));
        own = library;
    }
    void *designer = dlopen(own, RTLD_NOW | RTLD_LOCAL);
    if (!designer) {
        fprintf(stderr, "error: the Designer did not load: %s\n", dlerror());
        return 1;
    }
    int (*run)(int, const char *const *) = (int (*)(int, const char *const *))dlsym(designer, "dg_cli_main");
    if (!run) {
        fprintf(stderr, "error: this Designer has no command line\n");
        return 1;
    }
    return run(argc - 1, (const char *const *)(argv + 1));
}
