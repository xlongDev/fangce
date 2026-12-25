/** Whether a batch selection can actually use each migration action, and the
 *  exact tooltip that explains why not. Both commands skip books already in the
 *  target state, so a mixed selection is valid — only an all-same selection is
 *  a guaranteed no-op and gets disabled. */
export function migrationAvailability(
  books: ReadonlyArray<{ external: boolean }>,
  desktop: boolean,
) {
  const externalCount = books.filter((book) => book.external).length;
  const libraryCount = books.length - externalCount;
  return {
    externalCount,
    libraryCount,
    canCopyInto: desktop && externalCount > 0,
    canCopyOut: desktop && libraryCount > 0,
    copyIntoTip:
      externalCount === 0
        ? "所选书籍已在书库内"
        : libraryCount > 0
          ? `其中 ${externalCount} 本为原地读，将复制进书库（其余 ${libraryCount} 本跳过）`
          : `把选中的 ${externalCount} 本原地读书复制进书库，保留原文件`,
    copyOutTip:
      libraryCount === 0
        ? "所选书籍已是原地读"
        : externalCount > 0
          ? `其中 ${libraryCount} 本为书库副本，将转为原地读（其余 ${externalCount} 本跳过）`
          : `把选中的 ${libraryCount} 本书库副本复制一份到书库外，标为原地读`,
  };
}
