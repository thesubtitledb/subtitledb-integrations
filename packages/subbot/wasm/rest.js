// What the engine calls to be interrupted: the worker sees to its messages meanwhile, and says
// whether the window is still wanted. Without JavaScript Promise Integration nothing can.
addToLibrary({
  subbot_rest:
    '=typeof WebAssembly.Suspending == "function" ? new WebAssembly.Suspending(() => Module["rest"]()) : () => 0',
});
