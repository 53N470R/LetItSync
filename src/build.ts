declare const __BUILD_INFO__: { version: string; commit: string; modified: boolean };
export const build = __BUILD_INFO__;
export const buildLabel = `Build ${build.version} · ${build.commit ? build.commit.slice(0, 7) : 'local'}${build.modified ? ' + changes' : ''}`;
