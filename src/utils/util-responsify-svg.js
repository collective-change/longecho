import * as d3 from "d3";

export function responsify(svg) {
  // get container + svg aspect ratio
  var container = d3.select(svg.node().parentNode),
    width = Number(svg.attr("width")) || parseInt(svg.style("width"), 10) || 800,
    height = Number(svg.attr("height")) || parseInt(svg.style("height"), 10) || 600,
    aspect = width / height;
  var resizeNamespace = container.attr("id") || svg.attr("id") || "svg";

  // add viewBox and preserveAspectRatio properties,
  // and call resize so that svg resizes on initial page load
  svg
    .attr("viewBox", "0 0 " + width + " " + height)
    .attr("preserveAspectRatio", "xMinYMid meet")
    .call(resize);

  // to register multiple listeners for same event type,
  // you need to add namespace, i.e., 'click.foo'
  // necessary if you call invoke this function for multiple svgs
  // api docs: https://github.com/mbostock/d3/wiki/Selections#on
  d3.select(window).on("resize." + resizeNamespace, resize);

  // get width of container and resize svg to fit it
  function resize() {
    var node = container.node();
    var targetWidth =
      (node && node.clientWidth) || parseInt(container.style("width"), 10);
    if (Number.isFinite(targetWidth) && targetWidth > 0) {
      svg.attr("width", targetWidth);
      svg.attr("height", Math.round(targetWidth / aspect));
    }
  }
}
